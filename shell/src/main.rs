// Transparent always-on-top WebView2 shell for Live2D Pets Option B PoC.
// Features verified for Windows 10/11 + Orca:
// 1. Clean DWM alpha transparency (SetLayeredWindowAttributes(LWA_ALPHA=255)
//    whenever WS_EX_LAYERED is enabled).
// 2. Scoped strictly to the Orca desktop window: hides when Orca is unfocused,
//    minimized, or hidden; tracks Orca's bottom-right corner using a saved offset;
//    exits cleanly when parent worker PID terminates.
// 3. Hybrid pixel-accurate click-through ("smart" mode, default):
//    - Transparent pixels pass ALL mouse clicks/scrolls straight through to Orca
//      via WS_EX_LAYERED | WS_EX_TRANSPARENT.
//    - Hovering over opaque model pixels automatically turns click-through OFF
//      so clicking/patting/dragging/right-clicking the character works immediately,
//      while keeping WS_EX_NOACTIVATE so clicking never steals focus from Orca.
// 4. Global cursor gaze tracking via GetCursorPos (~30 Hz), so head/eye/body
//    follow the cursor anywhere on screen even when click-through is ON.
// 5. Ctrl + Mouse Wheel smooth zoom (0.45x .. 2.20x):
//    - Lightweight WH_MOUSE_LL hook active on a dedicated thread; intercepts
//      WM_MOUSEWHEEL ONLY when Ctrl is held, Orca is active, and cursor is
//      inside the pet window bounds (returning non-zero prevents Orca page zoom).
//    - Scales the OS window anchored at its bottom-right corner, updates the
//      canvas cleanly, and persists zoom + drag offset to runtime/pet-ui.json.

use serde::{Deserialize, Serialize};
use std::borrow::Cow;
use std::cell::RefCell;
use std::fs;
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicI32, AtomicU32, AtomicU64, Ordering};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tao::dpi::LogicalSize;
use tao::event::{Event, StartCause, WindowEvent};
use tao::event_loop::{ControlFlow, EventLoopBuilder, EventLoopProxy};
use tao::platform::windows::{WindowBuilderExtWindows, WindowExtWindows};
use tao::window::WindowBuilder;
use windows::Win32::Foundation::{COLORREF, CloseHandle, HWND, LPARAM, LRESULT, POINT, RECT, WPARAM};
use windows::Win32::Graphics::Dwm::{
    DWM_BB_BLURREGION, DWM_BB_ENABLE, DWM_BLURBEHIND, DWMWA_EXTENDED_FRAME_BOUNDS,
    DwmEnableBlurBehindWindow, DwmGetWindowAttribute,
};
use windows::Win32::Graphics::Gdi::{
    CreateRectRgn, DeleteObject, GetMonitorInfoW, MONITOR_DEFAULTTONEAREST, MONITORINFO,
    MonitorFromWindow,
};
use windows::Win32::System::Threading::{
    OpenProcess, PROCESS_NAME_WIN32, PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_SYNCHRONIZE,
    QueryFullProcessImageNameW, WaitForSingleObject,
};
use windows::Win32::UI::HiDpi::{
    DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2, GetDpiForWindow, SetProcessDpiAwarenessContext,
};
use windows::Win32::UI::Input::KeyboardAndMouse::{GetAsyncKeyState, VK_CONTROL, VK_ESCAPE};
use windows::Win32::UI::WindowsAndMessaging::{
    CallNextHookEx, DispatchMessageW, EnumWindows, GW_OWNER, GWL_EXSTYLE, GWL_STYLE,
    GetClassNameW, GetCursorPos, GetForegroundWindow, GetMessageW, GetWindow, GetWindowLongPtrW,
    GetWindowRect, GetWindowTextLengthW, GetWindowTextW, GetWindowThreadProcessId, HWND_TOPMOST,
    IsIconic, IsWindow, IsWindowVisible, LWA_ALPHA, MSG, MSLLHOOKSTRUCT, PostThreadMessageW,
    SW_HIDE, SW_SHOWNOACTIVATE, SWP_FRAMECHANGED, SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOSIZE,
    SetLayeredWindowAttributes, SetWindowLongPtrW, SetWindowPos, SetWindowsHookExW, ShowWindow,
    TranslateMessage, UnhookWindowsHookEx, WH_MOUSE_LL, WM_LBUTTONDOWN, WM_MBUTTONDOWN,
    WM_MOUSEWHEEL, WM_QUIT, WM_RBUTTONDOWN, WS_CAPTION, WS_EX_LAYERED, WS_EX_NOACTIVATE,
    WS_EX_TOOLWINDOW, WS_EX_TOPMOST, WS_EX_TRANSPARENT,
};
use windows::core::PWSTR;
use wry::http::{Response, StatusCode, header::CONTENT_TYPE};
use wry::{WebViewBuilder, WebViewExtWindows};

const BASE_WIDTH: f64 = 340.0;
const BASE_HEIGHT: f64 = 440.0;
const MIN_ZOOM: f64 = 0.45;
const MAX_ZOOM: f64 = 2.20;
const ZOOM_STEP: f64 = 0.08;

// Shared state read lock-free by the WH_MOUSE_LL hook thread.
static HOOK_ACTIVE: AtomicBool = AtomicBool::new(false);
static HOOK_RECT_L: AtomicI32 = AtomicI32::new(0);
static HOOK_RECT_T: AtomicI32 = AtomicI32::new(0);
static HOOK_RECT_R: AtomicI32 = AtomicI32::new(0);
static HOOK_RECT_B: AtomicI32 = AtomicI32::new(0);
static HOOK_LAST_HOVER_HIT: AtomicBool = AtomicBool::new(false);
static HOOK_MENU_OPEN: AtomicBool = AtomicBool::new(false);
static HOOK_MODE_IS_ALWAYS: AtomicBool = AtomicBool::new(false);
static HOOK_MODE_IS_NEVER: AtomicBool = AtomicBool::new(false);
static HOOK_ZOOM_GRACE_UNTIL_MS: AtomicU64 = AtomicU64::new(0);
static HOOK_THREAD_ID: AtomicU32 = AtomicU32::new(0);

thread_local! {
    static TL_HOOK_PROXY: RefCell<Option<EventLoopProxy<UserEvent>>> = const { RefCell::new(None) };
}

fn now_epoch_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "kebab-case")]
enum ClickMode {
    Smart,
    Always,
    Never,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct UiPrefs {
    zoom: f64,
    #[serde(default)]
    offset_x: Option<i32>,
    #[serde(default)]
    offset_y: Option<i32>,
}

impl Default for UiPrefs {
    fn default() -> Self {
        Self {
            zoom: 1.0,
            offset_x: None,
            offset_y: None,
        }
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
struct PinPrefs {
    #[serde(default)]
    mode: String,
    #[serde(default)]
    session_id: String,
    #[serde(default)]
    refresh_nonce: u64,
}

#[derive(Debug, Clone)]
struct CliConfig {
    web_dir: PathBuf,
    state_file: Option<PathBuf>,
    prefs_file: Option<PathBuf>,
    pin_file: Option<PathBuf>,
    orca_data_dir: Option<PathBuf>,
    parent_pid: Option<u32>,
    smoke_test: bool,
    width: f64,
    height: f64,
    click_mode: ClickMode,
}

#[derive(Debug, Deserialize)]
struct ControlState {
    #[serde(default)]
    workspace_id: Option<String>,
    #[serde(default)]
    click_mode: Option<ClickMode>,
    #[serde(default)]
    click_through: Option<bool>,
    #[serde(default = "default_true")]
    orca_only: bool,
    #[serde(default)]
    visible: Option<bool>,
}

#[derive(Debug, Deserialize)]
struct ProfileIndexDoc {
    #[serde(rename = "activeProfileId")]
    active_profile_id: Option<String>,
}

#[derive(Debug, Deserialize)]
struct ActiveViewDoc {
    #[serde(rename = "activeView")]
    active_view: Option<String>,
}

struct OrcaViewTracker {
    data_dir: Option<PathBuf>,
    index_mtime: Option<SystemTime>,
    active_profile_id: String,
    view_mtime: Option<SystemTime>,
    active_view: String,
    last_check: Instant,
}

impl OrcaViewTracker {
    fn new(data_dir: Option<PathBuf>) -> Self {
        let mut tracker = Self {
            data_dir,
            index_mtime: None,
            active_profile_id: "local-default".into(),
            view_mtime: None,
            active_view: "terminal".into(),
            last_check: Instant::now() - Duration::from_secs(10),
        };
        let _ = tracker.is_workspace_view();
        tracker
    }

    fn is_workspace_view(&mut self) -> bool {
        let Some(ref dir) = self.data_dir else {
            return true;
        };
        if self.last_check.elapsed() < Duration::from_millis(75) {
            return self.active_view == "terminal";
        }
        self.last_check = Instant::now();

        let index_path = dir.join("orca-profile-index.json");
        if let Ok(meta) = fs::metadata(&index_path) {
            let mtime = meta.modified().ok();
            if mtime.is_some() && mtime != self.index_mtime {
                self.index_mtime = mtime;
                if let Ok(raw) = fs::read_to_string(&index_path) {
                    if let Ok(doc) = serde_json::from_str::<ProfileIndexDoc>(&raw) {
                        if let Some(pid) = doc.active_profile_id {
                            if !pid.is_empty() && pid != self.active_profile_id {
                                self.active_profile_id = pid;
                                self.view_mtime = None;
                            }
                        }
                    }
                }
            }
        }

        let view_path = dir
            .join("profiles")
            .join(&self.active_profile_id)
            .join("active-view.json");
        if let Ok(meta) = fs::metadata(&view_path) {
            let mtime = meta.modified().ok();
            if mtime.is_some() && mtime != self.view_mtime {
                self.view_mtime = mtime;
                if let Ok(raw) = fs::read_to_string(&view_path) {
                    if let Ok(doc) = serde_json::from_str::<ActiveViewDoc>(&raw) {
                        if let Some(view) = doc.active_view {
                            if !view.is_empty() && view != self.active_view {
                                eprintln!("[live2d-shell] orca activeView={view}");
                                self.active_view = view;
                            }
                        }
                    }
                }
            }
        }

        self.active_view == "terminal"
    }
}

fn default_true() -> bool {
    true
}

#[derive(Debug, Deserialize)]
#[serde(tag = "cmd", rename_all = "kebab-case")]
enum IpcCommand {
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
enum UserEvent {
    Ipc(String),
    WheelZoom { steps: f64 },
    DismissMenu,
}

fn parse_args() -> CliConfig {
    let exe_dir = std::env::current_exe()
        .ok()
        .and_then(|p| p.parent().map(Path::to_path_buf))
        .unwrap_or_else(|| PathBuf::from("."));
    let default_orca_dir = std::env::var_os("APPDATA").map(|p| PathBuf::from(p).join("orca"));
    let mut cfg = CliConfig {
        web_dir: exe_dir.join("web"),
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

fn load_prefs(path: Option<&Path>) -> UiPrefs {
    let Some(p) = path else {
        return UiPrefs::default();
    };
    let Ok(raw) = fs::read_to_string(p) else {
        return UiPrefs::default();
    };
    let mut prefs = serde_json::from_str::<UiPrefs>(&raw).unwrap_or_default();
    if !prefs.zoom.is_finite() {
        prefs.zoom = 1.0;
    }
    prefs.zoom = prefs.zoom.clamp(MIN_ZOOM, MAX_ZOOM);
    prefs
}

fn save_prefs(path: Option<&Path>, prefs: &UiPrefs) {
    let Some(p) = path else {
        return;
    };
    if let Some(parent) = p.parent() {
        let _ = fs::create_dir_all(parent);
    }
    if let Ok(json) = serde_json::to_string_pretty(prefs) {
        let _ = fs::write(p, json);
    }
}

fn load_pin_prefs(path: Option<&Path>) -> PinPrefs {
    let Some(p) = path else {
        return PinPrefs {
            mode: "workspace".into(),
            session_id: String::new(),
            refresh_nonce: 0,
        };
    };
    let Ok(raw) = fs::read_to_string(p) else {
        return PinPrefs {
            mode: "workspace".into(),
            session_id: String::new(),
            refresh_nonce: 0,
        };
    };
    let mut pin = serde_json::from_str::<PinPrefs>(&raw).unwrap_or_default();
    if pin.mode.is_empty() {
        pin.mode = "workspace".into();
    }
    pin
}

fn save_pin_prefs(path: Option<&Path>, pin: &PinPrefs) {
    let Some(p) = path else {
        return;
    };
    if let Some(parent) = p.parent() {
        let _ = fs::create_dir_all(parent);
    }
    if let Ok(json) = serde_json::to_string(pin) {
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

fn resolve_safe_path(base: &Path, uri_path: &str) -> Option<PathBuf> {
    let trimmed = uri_path.trim_start_matches('/');
    let rel = if trimmed.is_empty() {
        "index.html"
    } else {
        trimmed
    };
    let mut candidate = base.to_path_buf();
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

fn reassert_dwm_transparency(hwnd: HWND) {
    unsafe {
        let region = CreateRectRgn(0, 0, -1, -1);
        let bb = DWM_BLURBEHIND {
            dwFlags: DWM_BB_ENABLE | DWM_BB_BLURREGION,
            fEnable: true.into(),
            hRgnBlur: region,
            fTransitionOnMaximized: false.into(),
        };
        let _ = DwmEnableBlurBehindWindow(hwnd, &bb);
        let _ = DeleteObject(region.into());
    }
}

fn apply_ex_style(hwnd: HWND, click_through: bool) {
    unsafe {
        let current = GetWindowLongPtrW(hwnd, GWL_EXSTYLE);
        let mut next = current | (WS_EX_TOOLWINDOW.0 as isize) | (WS_EX_NOACTIVATE.0 as isize);
        if click_through {
            next |= (WS_EX_LAYERED.0 as isize) | (WS_EX_TRANSPARENT.0 as isize);
        } else {
            next &= !((WS_EX_LAYERED.0 as isize) | (WS_EX_TRANSPARENT.0 as isize));
        }
        if next != current {
            let _ = SetWindowLongPtrW(hwnd, GWL_EXSTYLE, next);
            if click_through {
                let _ = SetLayeredWindowAttributes(hwnd, COLORREF(0), 255, LWA_ALPHA);
            }
            let _ = SetWindowPos(
                hwnd,
                Some(HWND_TOPMOST),
                0,
                0,
                0,
                0,
                SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE | SWP_FRAMECHANGED,
            );
            reassert_dwm_transparency(hwnd);
        }
    }
}

fn is_parent_alive(pid: u32) -> bool {
    unsafe {
        match OpenProcess(PROCESS_SYNCHRONIZE, false, pid) {
            Ok(handle) => {
                let wait = WaitForSingleObject(handle, 0);
                let _ = CloseHandle(handle);
                wait.0 == 0x0000_0102
            }
            Err(_) => false,
        }
    }
}

struct FindOrcaCtx {
    self_pid: u32,
    found: Option<(HWND, u32)>,
}

fn read_window_title(hwnd: HWND) -> String {
    unsafe {
        let len = GetWindowTextLengthW(hwnd);
        if len <= 0 {
            return String::new();
        }
        let mut buf = vec![0u16; (len + 1) as usize];
        let copied = GetWindowTextW(hwnd, &mut buf);
        String::from_utf16_lossy(&buf[..copied.max(0) as usize])
    }
}

fn read_class_name(hwnd: HWND) -> String {
    unsafe {
        let mut buf = [0u16; 128];
        let len = GetClassNameW(hwnd, &mut buf);
        String::from_utf16_lossy(&buf[..len.max(0) as usize])
    }
}

unsafe extern "system" fn enum_orca_window(hwnd: HWND, lparam: LPARAM) -> windows::core::BOOL {
    let ctx = &mut *(lparam.0 as *mut FindOrcaCtx);
    if !IsWindowVisible(hwnd).as_bool() {
        return true.into();
    }
    let mut pid = 0u32;
    GetWindowThreadProcessId(hwnd, Some(&mut pid));
    if pid == ctx.self_pid || pid == 0 {
        return true.into();
    }
    if let Ok(owner) = GetWindow(hwnd, GW_OWNER) {
        if !owner.is_invalid() {
            return true.into();
        }
    }
    if read_class_name(hwnd) != "Chrome_WidgetWin_1" {
        return true.into();
    }
    let title = read_window_title(hwnd);
    if title == "Orca" || title.ends_with(" - Orca") || title.ends_with(" — Orca") {
        let mut r = RECT::default();
        if GetWindowRect(hwnd, &mut r).is_ok()
            && (r.right - r.left) > 300
            && (r.bottom - r.top) > 200
        {
            ctx.found = Some((hwnd, pid));
            return false.into();
        }
    }
    true.into()
}

fn find_orca_window(self_pid: u32) -> Option<(HWND, u32)> {
    let mut ctx = FindOrcaCtx {
        self_pid,
        found: None,
    };
    unsafe {
        let _ = EnumWindows(Some(enum_orca_window), LPARAM(&mut ctx as *mut _ as isize));
    }
    ctx.found
}

fn get_window_rect_physical(hwnd: HWND) -> Option<RECT> {
    unsafe {
        let mut r = RECT::default();
        let hr = DwmGetWindowAttribute(
            hwnd,
            DWMWA_EXTENDED_FRAME_BOUNDS,
            &mut r as *mut _ as *mut core::ffi::c_void,
            std::mem::size_of::<RECT>() as u32,
        );
        if hr.is_ok() && r.right > r.left && r.bottom > r.top {
            return Some(r);
        }
        if GetWindowRect(hwnd, &mut r).is_ok() && r.right > r.left && r.bottom > r.top {
            return Some(r);
        }
        None
    }
}

fn process_exe_name_lower(pid: u32) -> Option<String> {
    if pid == 0 {
        return None;
    }
    unsafe {
        let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid).ok()?;
        let mut buf = [0u16; 512];
        let mut len = buf.len() as u32;
        let ok = QueryFullProcessImageNameW(
            handle,
            PROCESS_NAME_WIN32,
            PWSTR(buf.as_mut_ptr()),
            &mut len,
        )
        .is_ok();
        let _ = CloseHandle(handle);
        if !ok || len == 0 {
            return None;
        }
        let full = String::from_utf16_lossy(&buf[..len as usize]);
        let base = full.rsplit(['\\', '/']).next().unwrap_or(&full);
        Some(base.to_ascii_lowercase())
    }
}

/// Detects transient region-screenshot / system HUD overlays (Win+Shift+S, Snipping Tool,
/// Snipaste, PixPin, ShareX, WeChat/QQ/Feishu borderless topmost fullscreen snipping layer)
/// so triggering a screenshot while viewing Orca never hides the pet.
fn is_transient_capture_overlay(fg: HWND, fg_pid: u32) -> bool {
    if let Some(exe) = process_exe_name_lower(fg_pid) {
        if matches!(
            exe.as_str(),
            "screenclippinghost.exe"
                | "snippingtool.exe"
                | "snipaste.exe"
                | "pixpin.exe"
                | "sharex.exe"
                | "picpick.exe"
                | "fscapture.exe"
                | "flameshot.exe"
                | "shellexperiencehost.exe"
                | "searchhost.exe"
                | "textinputhost.exe"
                | "gamebar.exe"
                | "gamebarftserver.exe"
        ) {
            return true;
        }
    }
    unsafe {
        let ex_style = GetWindowLongPtrW(fg, GWL_EXSTYLE) as u32;
        let style = GetWindowLongPtrW(fg, GWL_STYLE) as u32;
        if (ex_style & WS_EX_TOPMOST.0) != 0 && (style & WS_CAPTION.0) == 0 {
            let mut wr = RECT::default();
            if GetWindowRect(fg, &mut wr).is_ok() {
                let hmon = MonitorFromWindow(fg, MONITOR_DEFAULTTONEAREST);
                let mut mi = MONITORINFO {
                    cbSize: std::mem::size_of::<MONITORINFO>() as u32,
                    ..Default::default()
                };
                if GetMonitorInfoW(hmon, &mut mi).as_bool() {
                    let mw = (mi.rcMonitor.right - mi.rcMonitor.left).max(1);
                    let mh = (mi.rcMonitor.bottom - mi.rcMonitor.top).max(1);
                    let ww = wr.right - wr.left;
                    let wh = wr.bottom - wr.top;
                    if ww >= (mw * 95 / 100) && wh >= (mh * 95 / 100) {
                        return true;
                    }
                }
            }
        }
    }
    false
}

/// Returns `(should_show, in_capture_overlay)`.
fn check_orca_visibility(
    orca_hwnd: HWND,
    orca_pid: u32,
    self_hwnd: HWND,
    self_pid: u32,
    was_shown: bool,
) -> (bool, bool) {
    unsafe {
        if !IsWindow(Some(orca_hwnd)).as_bool() || !IsWindowVisible(orca_hwnd).as_bool() {
            return (false, false);
        }
        if IsIconic(orca_hwnd).as_bool() {
            return (false, false);
        }
        let fg = GetForegroundWindow();
        if fg.is_invalid() {
            // Brief transitional state during Win+Shift+S / Alt+PrtSc focus handoff.
            return (was_shown, was_shown);
        }
        if fg == orca_hwnd || fg == self_hwnd {
            return (true, false);
        }
        let mut fg_pid = 0u32;
        GetWindowThreadProcessId(fg, Some(&mut fg_pid));
        if fg_pid == orca_pid || fg_pid == self_pid {
            return (true, false);
        }
        if was_shown && is_transient_capture_overlay(fg, fg_pid) {
            return (true, true);
        }
        (false, false)
    }
}

fn update_hook_rect(sr: Option<RECT>) {
    if let Some(r) = sr {
        HOOK_RECT_L.store(r.left, Ordering::Relaxed);
        HOOK_RECT_T.store(r.top, Ordering::Relaxed);
        HOOK_RECT_R.store(r.right, Ordering::Relaxed);
        HOOK_RECT_B.store(r.bottom, Ordering::Relaxed);
    }
}

/// Low-level mouse hook so Ctrl+Wheel zooms the pet when hovering the character
/// (or in `never` drag mode, or within an active zoom gesture grace window) while
/// passing Ctrl+Wheel over transparent blank space straight through to Orca.
unsafe extern "system" fn mouse_ll_proc(ncode: i32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
    if ncode >= 0 && HOOK_ACTIVE.load(Ordering::Relaxed) {
        let msg_id = wparam.0 as u32;
        if HOOK_MENU_OPEN.load(Ordering::Relaxed)
            && matches!(msg_id, WM_LBUTTONDOWN | WM_RBUTTONDOWN | WM_MBUTTONDOWN)
        {
            let info = &*(lparam.0 as *const MSLLHOOKSTRUCT);
            let l = HOOK_RECT_L.load(Ordering::Relaxed);
            let t = HOOK_RECT_T.load(Ordering::Relaxed);
            let r = HOOK_RECT_R.load(Ordering::Relaxed);
            let b = HOOK_RECT_B.load(Ordering::Relaxed);
            let in_rect = info.pt.x >= l && info.pt.x < r && info.pt.y >= t && info.pt.y < b;
            if !in_rect {
                TL_HOOK_PROXY.with(|slot| {
                    if let Some(proxy) = slot.borrow().as_ref() {
                        let _ = proxy.send_event(UserEvent::DismissMenu);
                    }
                });
            }
        }
        if msg_id == WM_MOUSEWHEEL {
            let ctrl_down = (GetAsyncKeyState(VK_CONTROL.0 as i32) as u16 & 0x8000) != 0;
            if ctrl_down {
                let info = &*(lparam.0 as *const MSLLHOOKSTRUCT);
                let x = info.pt.x;
                let y = info.pt.y;
                let l = HOOK_RECT_L.load(Ordering::Relaxed);
                let t = HOOK_RECT_T.load(Ordering::Relaxed);
                let r = HOOK_RECT_R.load(Ordering::Relaxed);
                let b = HOOK_RECT_B.load(Ordering::Relaxed);
                let in_rect = x >= l && x < r && y >= t && y < b;
                if in_rect {
                    let over_body = HOOK_LAST_HOVER_HIT.load(Ordering::Relaxed)
                        || HOOK_MENU_OPEN.load(Ordering::Relaxed);
                    let is_never = HOOK_MODE_IS_NEVER.load(Ordering::Relaxed);
                    let is_always = HOOK_MODE_IS_ALWAYS.load(Ordering::Relaxed);
                    let now_ms = now_epoch_ms();
                    let in_grace = now_ms < HOOK_ZOOM_GRACE_UNTIL_MS.load(Ordering::Relaxed);
                    let allow_zoom = if is_always {
                        over_body || in_grace
                    } else if is_never {
                        true
                    } else {
                        over_body || in_grace
                    };
                    if allow_zoom {
                        let wheel_delta = ((info.mouseData >> 16) as u16) as i16;
                        let steps = (wheel_delta as f64) / 120.0;
                        if steps.abs() > 0.01 {
                            let sent = TL_HOOK_PROXY.with(|slot| {
                                if let Some(proxy) = slot.borrow().as_ref() {
                                    proxy.send_event(UserEvent::WheelZoom { steps }).is_ok()
                                } else {
                                    false
                                }
                            });
                            if sent {
                                HOOK_ZOOM_GRACE_UNTIL_MS.store(now_ms + 900, Ordering::Relaxed);
                                // Consume Ctrl+Wheel so Orca does not simultaneously zoom.
                                return LRESULT(1);
                            }
                        }
                    }
                }
            }
        }
    }
    CallNextHookEx(None, ncode, wparam, lparam)
}

fn spawn_mouse_hook_thread(proxy: EventLoopProxy<UserEvent>) {
    std::thread::spawn(move || unsafe {
        TL_HOOK_PROXY.with(|slot| {
            *slot.borrow_mut() = Some(proxy);
        });
        let tid = windows::Win32::System::Threading::GetCurrentThreadId();
        HOOK_THREAD_ID.store(tid, Ordering::Release);
        let hook = SetWindowsHookExW(WH_MOUSE_LL, Some(mouse_ll_proc), None, 0);
        match hook {
            Ok(hhk) => {
                eprintln!("[live2d-shell] Ctrl+Wheel hook installed tid={tid}");
                let mut msg = MSG::default();
                while GetMessageW(&mut msg, None, 0, 0).as_bool() {
                    let _ = TranslateMessage(&msg);
                    DispatchMessageW(&msg);
                }
                let _ = UnhookWindowsHookEx(hhk);
            }
            Err(err) => {
                eprintln!("[live2d-shell] Ctrl+Wheel hook failed: {err}");
            }
        }
    });
}

fn shutdown_mouse_hook() {
    HOOK_ACTIVE.store(false, Ordering::Relaxed);
    let tid = HOOK_THREAD_ID.swap(0, Ordering::AcqRel);
    if tid != 0 {
        unsafe {
            let _ = PostThreadMessageW(tid, WM_QUIT, WPARAM(0), LPARAM(0));
        }
    }
}

fn apply_zoom_to_window(
    hwnd: HWND,
    base_w: f64,
    base_h: f64,
    zoom: f64,
    orca_rect: Option<RECT>,
    manual_offset: &mut Option<(i32, i32)>,
) -> Option<RECT> {
    let dpi = unsafe { GetDpiForWindow(hwnd) }.max(96) as f64;
    let scale = dpi / 96.0;
    let new_w = (base_w * zoom * scale).round().max(120.0) as i32;
    let new_h = (base_h * zoom * scale).round().max(150.0) as i32;
    let sr = get_window_rect_physical(hwnd)?;
    // Anchor at bottom-right corner so the character stands in place while scaling.
    let anchor_r = sr.right;
    let anchor_b = sr.bottom;
    let mut nx = anchor_r - new_w;
    let mut ny = anchor_b - new_h;
    if let Some(or) = orca_rect {
        nx = nx.clamp(or.left, (or.right - new_w).max(or.left));
        ny = ny.clamp(or.top, (or.bottom - new_h).max(or.top));
        *manual_offset = Some((nx - or.right, ny - or.bottom));
    }
    unsafe {
        let _ = SetWindowPos(
            hwnd,
            Some(HWND_TOPMOST),
            nx,
            ny,
            new_w,
            new_h,
            SWP_NOACTIVATE,
        );
    }
    let updated = get_window_rect_physical(hwnd);
    update_hook_rect(updated);
    updated
}

fn main() {
    unsafe {
        let _ = SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
    }
    let cfg = parse_args();
    let web_dir = fs::canonicalize(&cfg.web_dir).unwrap_or_else(|_| cfg.web_dir.clone());
    let self_pid = std::process::id();
    let mut prefs = load_prefs(cfg.prefs_file.as_deref());
    let mut pin_prefs = load_pin_prefs(cfg.pin_file.as_deref());
    let mut zoom = prefs.zoom;
    eprintln!(
        "[live2d-shell] start web_dir={} state_file={:?} parent_pid={:?} smoke_test={} click_mode={:?} zoom={zoom:.2}",
        web_dir.display(),
        cfg.state_file,
        cfg.parent_pid,
        cfg.smoke_test,
        cfg.click_mode
    );

    let event_loop = EventLoopBuilder::<UserEvent>::with_user_event().build();
    let proxy = event_loop.create_proxy();
    let hook_proxy = event_loop.create_proxy();

    let init_w = (cfg.width * zoom).round().max(120.0);
    let init_h = (cfg.height * zoom).round().max(150.0);
    let window = WindowBuilder::new()
        .with_title("Orca Live2D Pet PoC")
        .with_decorations(false)
        .with_transparent(true)
        .with_always_on_top(true)
        .with_resizable(false)
        .with_skip_taskbar(true)
        .with_undecorated_shadow(false)
        .with_focused(false)
        .with_inner_size(LogicalSize::new(init_w, init_h))
        .build(&event_loop)
        .expect("failed to create transparent window");

    let hwnd = HWND(window.hwnd() as *mut core::ffi::c_void);
    let mut click_mode = cfg.click_mode;
    HOOK_MODE_IS_ALWAYS.store(click_mode == ClickMode::Always, Ordering::Relaxed);
    HOOK_MODE_IS_NEVER.store(click_mode == ClickMode::Never, Ordering::Relaxed);
    let mut is_click_through = click_mode != ClickMode::Never;
    let mut orca_only = true;
    let mut last_dpi = unsafe { GetDpiForWindow(hwnd) }.max(96);
    apply_ex_style(hwnd, is_click_through);

    let protocol_base = web_dir.clone();
    let webview = WebViewBuilder::new()
        .with_transparent(true)
        .with_background_color((0, 0, 0, 0))
        .with_custom_protocol("live2d".into(), move |_id, request| {
            let uri_path = request.uri().path();
            match resolve_safe_path(&protocol_base, uri_path) {
                Some(file_path) => match fs::read(&file_path) {
                    Ok(bytes) => Response::builder()
                        .status(StatusCode::OK)
                        .header(CONTENT_TYPE, mime_for(&file_path))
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
        })
        .with_ipc_handler(move |req| {
            let _ = proxy.send_event(UserEvent::Ipc(req.body().to_string()));
        })
        .with_url("http://live2d.localhost/index.html")
        .build(&window)
        .expect("failed to build WebView2");

    let _ = webview.set_background_color((0, 0, 0, 0));
    let _controller = webview.controller();
    reassert_dwm_transparency(hwnd);

    if !cfg.smoke_test {
        spawn_mouse_hook_thread(hook_proxy);
    }

    let mut last_state_raw = String::new();
    let mut last_poll = Instant::now() - Duration::from_secs(10);
    let mut last_cursor_tick = Instant::now() - Duration::from_secs(10);
    let mut last_cursor_pt = (i32::MIN, i32::MIN);
    let mut last_gaze_push = Instant::now() - Duration::from_secs(10);
    let mut last_orca_lookup = Instant::now() - Duration::from_secs(10);
    let mut prefs_dirty_at: Option<Instant> = None;
    let mut orca_target: Option<(HWND, u32)> = None;
    let mut view_tracker = OrcaViewTracker::new(cfg.orca_data_dir.clone());
    let mut has_active_workspace = true;
    let mut orca_fg_focused = true;
    let mut is_shown = true;
    let mut last_orca_rect: Option<RECT> = None;
    let mut manual_offset: Option<(i32, i32)> = match (prefs.offset_x, prefs.offset_y) {
        (Some(ox), Some(oy)) => Some((ox, oy)),
        _ => None,
    };
    let mut last_self_rect: Option<RECT> = None;
    let mut cursor_was_inside = false;
    let mut menu_open = false;
    let mut dragging_until = Instant::now();
    let mut smoke_deadline = if cfg.smoke_test {
        Some(Instant::now() + Duration::from_secs(20))
    } else {
        None
    };

    if let Some((oh, op)) = find_orca_window(self_pid) {
        orca_target = Some((oh, op));
        if let (Some(or), Some(sr)) = (get_window_rect_physical(oh), get_window_rect_physical(hwnd))
        {
            let sw = sr.right - sr.left;
            let sh = sr.bottom - sr.top;
            let dpi = unsafe { GetDpiForWindow(hwnd) }.max(96) as f64;
            let (ox, oy) = manual_offset.unwrap_or_else(|| {
                let pad_r = (16.0 * dpi / 96.0).round() as i32;
                let pad_b = (34.0 * dpi / 96.0).round() as i32;
                (-sw - pad_r, -sh - pad_b)
            });
            let nx = (or.right + ox).clamp(or.left, (or.right - sw).max(or.left));
            let ny = (or.bottom + oy).clamp(or.top, (or.bottom - sh).max(or.top));
            unsafe {
                let _ = SetWindowPos(
                    hwnd,
                    Some(HWND_TOPMOST),
                    nx,
                    ny,
                    0,
                    0,
                    SWP_NOSIZE | SWP_NOACTIVATE,
                );
            }
            last_orca_rect = Some(or);
            manual_offset = Some((nx - or.right, ny - or.bottom));
            last_self_rect = get_window_rect_physical(hwnd);
            update_hook_rect(last_self_rect);
            eprintln!("[live2d-shell] bound to Orca hwnd={oh:?} pid={op} pos=({nx},{ny}) zoom={zoom:.2}");
        }
    }

    let initial_show = if cfg.smoke_test || !orca_only {
        true
    } else if let Some((oh, op)) = orca_target {
        check_orca_visibility(oh, op, hwnd, self_pid, true).0 && view_tracker.is_workspace_view()
    } else {
        false
    };
    HOOK_ACTIVE.store(initial_show, Ordering::Relaxed);
    if !initial_show {
        is_shown = false;
        unsafe {
            let _ = ShowWindow(hwnd, SW_HIDE);
        }
    }

    event_loop.run(move |event, _, control_flow| {
        let tick_interval_ms = if is_shown {
            33
        } else if orca_fg_focused {
            75
        } else {
            240
        };
        *control_flow =
            ControlFlow::WaitUntil(Instant::now() + Duration::from_millis(tick_interval_ms));

        match event {
            Event::NewEvents(StartCause::ResumeTimeReached { .. }) | Event::MainEventsCleared => {
                if let Some(deadline) = smoke_deadline {
                    if Instant::now() >= deadline {
                        eprintln!("[live2d-shell] smoke-test timeout");
                        smoke_deadline = None;
                        std::process::exit(2);
                    }
                }

                // Debounced save for zoom/position preferences.
                if let Some(dirty_at) = prefs_dirty_at {
                    if dirty_at.elapsed() >= Duration::from_millis(400) {
                        prefs_dirty_at = None;
                        prefs.zoom = zoom;
                        if let Some((ox, oy)) = manual_offset {
                            prefs.offset_x = Some(ox);
                            prefs.offset_y = Some(oy);
                        }
                        save_prefs(cfg.prefs_file.as_deref(), &prefs);
                    }
                }

                // 30Hz when visible, throttled to ~4.5Hz when hidden in background.
                if last_cursor_tick.elapsed() >= Duration::from_millis(tick_interval_ms) {
                    last_cursor_tick = Instant::now();

                    if orca_target
                        .map(|(h, _)| unsafe { !IsWindow(Some(h)).as_bool() })
                        .unwrap_or(true)
                        && last_orca_lookup.elapsed() >= Duration::from_secs(1)
                    {
                        last_orca_lookup = Instant::now();
                        orca_target = find_orca_window(self_pid);
                        if let Some((oh, op)) = orca_target {
                            eprintln!("[live2d-shell] bound to Orca hwnd={oh:?} pid={op}");
                        }
                    }

                    let (orca_vis, in_capture_overlay) = if cfg.smoke_test || !orca_only {
                        (true, false)
                    } else if let Some((oh, op)) = orca_target {
                        check_orca_visibility(oh, op, hwnd, self_pid, is_shown)
                    } else {
                        (false, false)
                    };
                    orca_fg_focused = orca_vis;
                    let in_workspace_page =
                        cfg.smoke_test || (view_tracker.is_workspace_view() && has_active_workspace);
                    let should_show = orca_vis && in_workspace_page;

                    if should_show != is_shown {
                        is_shown = should_show;
                        HOOK_ACTIVE.store(is_shown, Ordering::Relaxed);
                        unsafe {
                            let _ = ShowWindow(
                                hwnd,
                                if is_shown {
                                    SW_SHOWNOACTIVATE
                                } else {
                                    SW_HIDE
                                },
                            );
                        }
                        if is_shown {
                            if !in_capture_overlay {
                                unsafe {
                                    let _ = SetWindowPos(
                                        hwnd,
                                        Some(HWND_TOPMOST),
                                        0,
                                        0,
                                        0,
                                        0,
                                        SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE,
                                    );
                                }
                            }
                            let _ = webview.evaluate_script(
                                "window.__setPetActive && window.__setPetActive(true);",
                            );
                        } else {
                            menu_open = false;
                            HOOK_MENU_OPEN.store(false, Ordering::Relaxed);
                            HOOK_LAST_HOVER_HIT.store(false, Ordering::Relaxed);
                            let _ = webview.evaluate_script(
                                "window.__setPetActive && window.__setPetActive(false);",
                            );
                        }
                    }

                    if menu_open {
                        let esc_down =
                            (unsafe { GetAsyncKeyState(VK_ESCAPE.0 as i32) } as u16 & 0x8000) != 0;
                        if esc_down {
                            menu_open = false;
                            HOOK_MENU_OPEN.store(false, Ordering::Relaxed);
                            let _ = webview.evaluate_script(
                                "window.__closeContextMenu && window.__closeContextMenu();",
                            );
                            if click_mode == ClickMode::Smart {
                                cursor_was_inside = false;
                                is_click_through = true;
                                apply_ex_style(hwnd, true);
                            }
                        }
                    }

                    if is_shown && !in_capture_overlay {
                        if let Some((oh, _)) = orca_target {
                            if let (Some(or), Some(sr)) =
                                (get_window_rect_physical(oh), get_window_rect_physical(hwnd))
                            {
                                let cur_dpi = unsafe { GetDpiForWindow(hwnd) }.max(96);
                                if cur_dpi != last_dpi {
                                    last_dpi = cur_dpi;
                                    last_self_rect = apply_zoom_to_window(
                                        hwnd,
                                        cfg.width,
                                        cfg.height,
                                        zoom,
                                         Some(or),
                                        &mut manual_offset,
                                    );
                                    prefs_dirty_at = Some(Instant::now());
                                } else if let Some(prev_sr) = last_self_rect {
                                    // Record manual drag offset whenever pet window moved while Orca stayed still.
                                    if (prev_sr.left != sr.left || prev_sr.top != sr.top)
                                        && last_orca_rect == Some(or)
                                    {
                                        manual_offset =
                                            Some((sr.left - or.right, sr.top - or.bottom));
                                        prefs_dirty_at = Some(Instant::now());
                                    }
                                }
                                let sw = sr.right - sr.left;
                                let sh = sr.bottom - sr.top;
                                let (ox, oy) = manual_offset.unwrap_or_else(|| {
                                    let dpi = unsafe { GetDpiForWindow(hwnd) }.max(96) as f64;
                                    (
                                        -sw - (16.0 * dpi / 96.0).round() as i32,
                                        -sh - (34.0 * dpi / 96.0).round() as i32,
                                    )
                                });
                                if last_orca_rect != Some(or) {
                                    let nx = (or.right + ox)
                                        .clamp(or.left, (or.right - sw).max(or.left));
                                    let ny = (or.bottom + oy)
                                        .clamp(or.top, (or.bottom - sh).max(or.top));
                                    unsafe {
                                        let _ = SetWindowPos(
                                            hwnd,
                                            Some(HWND_TOPMOST),
                                            nx,
                                            ny,
                                            0,
                                            0,
                                            SWP_NOSIZE | SWP_NOACTIVATE,
                                        );
                                    }
                                    last_orca_rect = Some(or);
                                    last_self_rect = get_window_rect_physical(hwnd);
                                } else {
                                    last_self_rect = Some(sr);
                                }
                                update_hook_rect(last_self_rect);
                            }
                        }

                        // Global cursor polling for gaze + smart pixel hit-probe.
                        let mut pt = POINT::default();
                        if unsafe { GetCursorPos(&mut pt) }.is_ok() {
                            let moved = (pt.x, pt.y) != last_cursor_pt;
                            if moved || last_gaze_push.elapsed() >= Duration::from_millis(120) {
                                last_cursor_pt = (pt.x, pt.y);
                                last_gaze_push = Instant::now();
                                if let Some(sr) =
                                    last_self_rect.or_else(|| get_window_rect_physical(hwnd))
                                {
                                    let sw = (sr.right - sr.left).max(1) as f64;
                                    let sh = (sr.bottom - sr.top).max(1) as f64;
                                    let inside = pt.x >= sr.left
                                        && pt.x < sr.right
                                        && pt.y >= sr.top
                                        && pt.y < sr.bottom;
                                    let lx = (pt.x - sr.left) as f64 / sw;
                                    let ly = (pt.y - sr.top) as f64 / sh;
                                    let (gx, gy) = if let Some(or) = last_orca_rect {
                                        let cx = (sr.left + sr.right) as f64 * 0.5;
                                        let cy = (sr.top + sr.bottom) as f64 * 0.4;
                                        let rx = ((or.right - or.left) as f64 * 0.55).max(200.0);
                                        let ry = ((or.bottom - or.top) as f64 * 0.55).max(200.0);
                                        (
                                            ((pt.x as f64 - cx) / rx).clamp(-1.0, 1.0),
                                            ((cy - pt.y as f64) / ry).clamp(-1.0, 1.0),
                                        )
                                    } else {
                                        (
                                            ((lx - 0.5) * 0.8).clamp(-1.0, 1.0),
                                            ((0.4 - ly) * 0.8).clamp(-1.0, 1.0),
                                        )
                                    };

                                    if menu_open {
                                        if is_click_through {
                                            is_click_through = false;
                                            apply_ex_style(hwnd, false);
                                        }
                                        let js = format!(
                                            "window.__onGlobalCursor && window.__onGlobalCursor({gx:.3},{gy:.3});"
                                        );
                                        let _ = webview.evaluate_script(&js);
                                    } else if click_mode == ClickMode::Smart
                                        && Instant::now() >= dragging_until
                                    {
                                        if inside {
                                            cursor_was_inside = true;
                                            let js = format!(
                                                "window.__onGlobalCursor && window.__onGlobalCursor({gx:.3},{gy:.3});window.__probeHit && window.__probeHit({lx:.4},{ly:.4});"
                                            );
                                            let _ = webview.evaluate_script(&js);
                                        } else {
                                            if cursor_was_inside {
                                                cursor_was_inside = false;
                                                HOOK_LAST_HOVER_HIT.store(false, Ordering::Relaxed);
                                                if !is_click_through {
                                                    is_click_through = true;
                                                    apply_ex_style(hwnd, true);
                                                }
                                                let js = format!(
                                                    "window.__onCursorLeave && window.__onCursorLeave();window.__onGlobalCursor && window.__onGlobalCursor({gx:.3},{gy:.3});"
                                                );
                                                let _ = webview.evaluate_script(&js);
                                            } else {
                                                let js = format!(
                                                    "window.__onGlobalCursor && window.__onGlobalCursor({gx:.3},{gy:.3});"
                                                );
                                                let _ = webview.evaluate_script(&js);
                                            }
                                        }
                                    } else {
                                        let js = format!(
                                            "window.__onGlobalCursor && window.__onGlobalCursor({gx:.3},{gy:.3});"
                                        );
                                        let _ = webview.evaluate_script(&js);
                                    }
                                }
                            }
                        }
                    }
                }

                // Low-frequency (300ms) parent-PID check & state file sync.
                if last_poll.elapsed() >= Duration::from_millis(300) {
                    last_poll = Instant::now();
                    if let Some(pid) = cfg.parent_pid {
                        if !is_parent_alive(pid) {
                            eprintln!("[live2d-shell] parent pid {pid} exited; closing");
                            shutdown_mouse_hook();
                            *control_flow = ControlFlow::Exit;
                            return;
                        }
                    }
                    if let Some(ref state_path) = cfg.state_file {
                        if let Ok(raw) = fs::read_to_string(state_path) {
                            if raw != last_state_raw && !raw.trim().is_empty() {
                                if let Ok(ctrl) = serde_json::from_str::<ControlState>(&raw) {
                                    last_state_raw = raw.clone();
                                    if let Some(ref ws_id) = ctrl.workspace_id {
                                        has_active_workspace = !ws_id.is_empty();
                                    }
                                    let next_mode = ctrl.click_mode.unwrap_or_else(|| {
                                        match ctrl.click_through {
                                            Some(true) => ClickMode::Always,
                                            Some(false) => ClickMode::Never,
                                            None => click_mode,
                                        }
                                    });
                                    if next_mode != click_mode {
                                        click_mode = next_mode;
                                        HOOK_MODE_IS_ALWAYS.store(
                                            click_mode == ClickMode::Always,
                                            Ordering::Relaxed,
                                        );
                                        HOOK_MODE_IS_NEVER.store(
                                            click_mode == ClickMode::Never,
                                            Ordering::Relaxed,
                                        );
                                        eprintln!("[live2d-shell] click_mode={click_mode:?}");
                                        match click_mode {
                                            ClickMode::Always => {
                                                menu_open = false;
                                                HOOK_MENU_OPEN.store(false, Ordering::Relaxed);
                                                let _ = webview.evaluate_script(
                                                    "window.__closeContextMenu && window.__closeContextMenu();",
                                                );
                                                is_click_through = true;
                                                apply_ex_style(hwnd, true);
                                            }
                                            ClickMode::Never => {
                                                is_click_through = false;
                                                apply_ex_style(hwnd, false);
                                            }
                                            ClickMode::Smart => {
                                                if !menu_open {
                                                    is_click_through = true;
                                                    apply_ex_style(hwnd, true);
                                                }
                                            }
                                        }
                                    }
                                    orca_only = ctrl.orca_only;
                                    if ctrl.visible == Some(false) {
                                        shutdown_mouse_hook();
                                        *control_flow = ControlFlow::Exit;
                                        return;
                                    }
                                    if let Ok(json_literal) = serde_json::to_string(&raw) {
                                        let script = format!(
                                            "window.__onOrcaState && window.__onOrcaState(JSON.parse({json_literal}));"
                                        );
                                        let _ = webview.evaluate_script(&script);
                                    }
                                }
                            }
                        }
                    }
                }
            }
            Event::UserEvent(UserEvent::WheelZoom { steps }) => {
                let next_zoom = (zoom * (1.0 + steps * ZOOM_STEP)).clamp(MIN_ZOOM, MAX_ZOOM);
                if (next_zoom - zoom).abs() > 0.001 {
                    zoom = (next_zoom * 100.0).round() / 100.0;
                    last_self_rect = apply_zoom_to_window(
                        hwnd,
                        cfg.width,
                        cfg.height,
                        zoom,
                        last_orca_rect,
                        &mut manual_offset,
                    );
                    prefs_dirty_at = Some(Instant::now());
                    let pct = (zoom * 100.0).round() as i32;
                    let js = format!("window.__onZoomChanged && window.__onZoomChanged({zoom:.3}, {pct});");
                    let _ = webview.evaluate_script(&js);
                    eprintln!("[live2d-shell] zoom={zoom:.2} ({pct}%)");
                }
            }
            Event::UserEvent(UserEvent::DismissMenu) => {
                if menu_open {
                    menu_open = false;
                    HOOK_MENU_OPEN.store(false, Ordering::Relaxed);
                    let _ = webview.evaluate_script(
                        "window.__closeContextMenu && window.__closeContextMenu();",
                    );
                    if click_mode == ClickMode::Smart {
                        cursor_was_inside = false;
                        is_click_through = true;
                        apply_ex_style(hwnd, true);
                    }
                }
            }
            Event::UserEvent(UserEvent::Ipc(body)) => {
                match serde_json::from_str::<IpcCommand>(&body) {
                    Ok(IpcCommand::MenuState { open }) => {
                        menu_open = open && click_mode != ClickMode::Always;
                        HOOK_MENU_OPEN.store(menu_open, Ordering::Relaxed);
                        if menu_open {
                            if is_click_through {
                                is_click_through = false;
                                apply_ex_style(hwnd, false);
                            }
                        } else if click_mode == ClickMode::Smart {
                            cursor_was_inside = false;
                            HOOK_LAST_HOVER_HIT.store(false, Ordering::Relaxed);
                            if !is_click_through {
                                is_click_through = true;
                                apply_ex_style(hwnd, true);
                            }
                        }
                    }
                    Ok(IpcCommand::HitState { hit }) => {
                        HOOK_LAST_HOVER_HIT.store(hit, Ordering::Relaxed);
                        if click_mode == ClickMode::Smart
                            && !menu_open
                            && Instant::now() >= dragging_until
                        {
                            let want_ct = !hit;
                            if want_ct != is_click_through {
                                is_click_through = want_ct;
                                apply_ex_style(hwnd, is_click_through);
                            }
                        }
                    }
                    Ok(IpcCommand::WheelZoom { delta }) => {
                        let steps = if delta < 0.0 { 1.0 } else { -1.0 };
                        let next_zoom = (zoom * (1.0 + steps * ZOOM_STEP)).clamp(MIN_ZOOM, MAX_ZOOM);
                        if (next_zoom - zoom).abs() > 0.001 {
                            zoom = (next_zoom * 100.0).round() / 100.0;
                            last_self_rect = apply_zoom_to_window(
                                hwnd,
                                cfg.width,
                                cfg.height,
                                zoom,
                                last_orca_rect,
                                &mut manual_offset,
                            );
                            prefs_dirty_at = Some(Instant::now());
                            let pct = (zoom * 100.0).round() as i32;
                            let js = format!("window.__onZoomChanged && window.__onZoomChanged({zoom:.3}, {pct});");
                            let _ = webview.evaluate_script(&js);
                        }
                    }
                    Ok(IpcCommand::ResetZoom) => {
                        if (zoom - 1.0).abs() > 0.001 {
                            zoom = 1.0;
                            last_self_rect = apply_zoom_to_window(
                                hwnd,
                                cfg.width,
                                cfg.height,
                                zoom,
                                last_orca_rect,
                                &mut manual_offset,
                            );
                            prefs_dirty_at = Some(Instant::now());
                            let js = "window.__onZoomChanged && window.__onZoomChanged(1.000, 100);";
                            let _ = webview.evaluate_script(js);
                            eprintln!("[live2d-shell] zoom reset -> 1.00 (100%)");
                        }
                    }
                    Ok(IpcCommand::SelectTarget { mode, session_id }) => {
                        pin_prefs.mode = if mode == "session" && !session_id.is_empty() {
                            "session".into()
                        } else {
                            "workspace".into()
                        };
                        pin_prefs.session_id = if pin_prefs.mode == "session" {
                            session_id
                        } else {
                            String::new()
                        };
                        save_pin_prefs(cfg.pin_file.as_deref(), &pin_prefs);
                        eprintln!(
                            "[live2d-shell] select-target mode={} session={}",
                            pin_prefs.mode, pin_prefs.session_id
                        );
                    }
                    Ok(IpcCommand::RefreshSessions) => {
                        pin_prefs.refresh_nonce = now_epoch_ms();
                        save_pin_prefs(cfg.pin_file.as_deref(), &pin_prefs);
                    }
                    Ok(IpcCommand::StartDrag) => {
                        if click_mode != ClickMode::Always {
                            if is_click_through {
                                is_click_through = false;
                                apply_ex_style(hwnd, false);
                            }
                            dragging_until = Instant::now() + Duration::from_millis(600);
                            let _ = window.drag_window();
                        }
                    }
                    Ok(IpcCommand::Log { level, message }) => {
                        eprintln!("[live2d-web:{level}] {message}");
                    }
                    Ok(IpcCommand::ProbeResult { ok, detail }) => {
                        let pct = (zoom * 100.0).round() as i32;
                        let _ = webview.evaluate_script(&format!(
                            "window.__syncZoomPct && window.__syncZoomPct({pct});"
                        ));
                        eprintln!("[live2d-shell] PROBE ok={ok} detail={detail}");
                        if cfg.smoke_test {
                            std::process::exit(if ok { 0 } else { 1 });
                        }
                    }
                    Ok(IpcCommand::Quit) => {
                        shutdown_mouse_hook();
                        *control_flow = ControlFlow::Exit;
                    }
                    Err(err) => {
                        eprintln!("[live2d-shell] bad ipc payload: {err} raw={body}");
                    }
                }
            }
            Event::WindowEvent {
                event: WindowEvent::CloseRequested,
                ..
            } => {
                shutdown_mouse_hook();
                *control_flow = ControlFlow::Exit;
            }
            _ => {}
        }
    });
}
