use crate::config::{HorizontalAnchor, SHELL_WINDOW_TITLE, UiPrefs};
use serde::Deserialize;
use std::fs;
use std::path::PathBuf;
use std::time::{Duration, Instant, SystemTime};
use windows::Win32::Foundation::{COLORREF, CloseHandle, HWND, LPARAM, RECT, WPARAM};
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
use windows::Win32::UI::HiDpi::GetDpiForWindow;
use windows::Win32::UI::WindowsAndMessaging::{
    EnumWindows, GW_OWNER, GWL_EXSTYLE, GWL_STYLE, GetClassNameW, GetForegroundWindow, GetWindow,
    GetWindowLongPtrW, GetWindowRect, GetWindowTextLengthW, GetWindowTextW,
    GetWindowThreadProcessId, HWND_TOPMOST, IsIconic, IsWindow, IsWindowVisible, LWA_ALPHA,
    PostMessageW, SW_HIDE, SW_SHOWNOACTIVATE, SWP_FRAMECHANGED, SWP_NOACTIVATE, SWP_NOMOVE,
    SWP_NOSIZE, SetLayeredWindowAttributes, SetWindowLongPtrW, SetWindowPos, ShowWindow, WM_CLOSE,
    WS_CAPTION, WS_EX_LAYERED, WS_EX_NOACTIVATE, WS_EX_TOOLWINDOW, WS_EX_TOPMOST,
    WS_EX_TRANSPARENT,
};
use windows::core::PWSTR;

pub fn physical_window_rect(hwnd: HWND) -> Option<RECT> {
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

pub fn is_process_alive(pid: u32) -> bool {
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

/// Ensures rapid worker reloads never leave duplicate overlay windows on screen.
pub struct SingleInstanceGuard;

impl SingleInstanceGuard {
    pub fn close_previous_instances(self_hwnd: HWND) {
        unsafe extern "system" fn close_matching(
            hwnd: HWND,
            lparam: LPARAM,
        ) -> windows::core::BOOL {
            let self_hwnd = HWND(lparam.0 as *mut core::ffi::c_void);
            if hwnd != self_hwnd {
                let title = read_window_title(hwnd);
                if title == SHELL_WINDOW_TITLE || title == "Orca Live2D Pet PoC" {
                    let _ = PostMessageW(Some(hwnd), WM_CLOSE, WPARAM(0), LPARAM(0));
                }
            }
            true.into()
        }
        unsafe {
            let _ = EnumWindows(Some(close_matching), LPARAM(self_hwnd.0 as isize));
        }
    }
}

/// Encapsulates Win32 + DWM transparent overlay window operations.
#[derive(Clone, Copy)]
pub struct OverlayWindowController {
    hwnd: HWND,
}

impl OverlayWindowController {
    pub fn new(hwnd: HWND) -> Self {
        Self { hwnd }
    }

    pub fn hwnd(&self) -> HWND {
        self.hwnd
    }

    pub fn dpi(&self) -> u32 {
        unsafe { GetDpiForWindow(self.hwnd) }.max(96)
    }

    pub fn rect(&self) -> Option<RECT> {
        physical_window_rect(self.hwnd)
    }

    pub fn reassert_dwm_transparency(&self) {
        unsafe {
            let region = CreateRectRgn(0, 0, -1, -1);
            let bb = DWM_BLURBEHIND {
                dwFlags: DWM_BB_ENABLE | DWM_BB_BLURREGION,
                fEnable: true.into(),
                hRgnBlur: region,
                fTransitionOnMaximized: false.into(),
            };
            let _ = DwmEnableBlurBehindWindow(self.hwnd, &bb);
            let _ = DeleteObject(region.into());
        }
    }

    pub fn apply_ex_style(&self, click_through: bool) {
        unsafe {
            let current = GetWindowLongPtrW(self.hwnd, GWL_EXSTYLE);
            let mut next = current | (WS_EX_TOOLWINDOW.0 as isize) | (WS_EX_NOACTIVATE.0 as isize);
            if click_through {
                next |= (WS_EX_LAYERED.0 as isize) | (WS_EX_TRANSPARENT.0 as isize);
            } else {
                next &= !((WS_EX_LAYERED.0 as isize) | (WS_EX_TRANSPARENT.0 as isize));
            }
            if next != current {
                let _ = SetWindowLongPtrW(self.hwnd, GWL_EXSTYLE, next);
                if click_through {
                    let _ = SetLayeredWindowAttributes(self.hwnd, COLORREF(0), 255, LWA_ALPHA);
                }
                let _ = SetWindowPos(
                    self.hwnd,
                    Some(HWND_TOPMOST),
                    0,
                    0,
                    0,
                    0,
                    SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE | SWP_FRAMECHANGED,
                );
                self.reassert_dwm_transparency();
            }
        }
    }

    pub fn set_visible(&self, visible: bool, reassert_topmost: bool) {
        unsafe {
            let _ = ShowWindow(
                self.hwnd,
                if visible { SW_SHOWNOACTIVATE } else { SW_HIDE },
            );
            if visible && reassert_topmost {
                let _ = SetWindowPos(
                    self.hwnd,
                    Some(HWND_TOPMOST),
                    0,
                    0,
                    0,
                    0,
                    SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE,
                );
            }
        }
    }

    pub fn set_position(&self, x: i32, y: i32) {
        unsafe {
            let _ = SetWindowPos(
                self.hwnd,
                Some(HWND_TOPMOST),
                x,
                y,
                0,
                0,
                SWP_NOSIZE | SWP_NOACTIVATE,
            );
        }
    }

    /// Resizes the overlay window around its active corner anchor (bottom-left or bottom-right).
    pub fn apply_zoom(
        &self,
        base_w: f64,
        base_h: f64,
        zoom: f64,
        orca_rect: Option<RECT>,
        prefs: &mut UiPrefs,
    ) -> Option<RECT> {
        let scale = self.dpi() as f64 / 96.0;
        let new_w = (base_w * zoom * scale).round().max(120.0) as i32;
        let new_h = (base_h * zoom * scale).round().max(150.0) as i32;
        let sr = self.rect()?;
        let mut nx = match prefs.anchor() {
            HorizontalAnchor::Left => sr.left,
            HorizontalAnchor::Right => sr.right - new_w,
        };
        let mut ny = sr.bottom - new_h;
        if let Some(or) = orca_rect {
            nx = nx.clamp(or.left, (or.right - new_w).max(or.left));
            ny = ny.clamp(or.top, (or.bottom - new_h).max(or.top));
            let next_sr = RECT {
                left: nx,
                top: ny,
                right: nx + new_w,
                bottom: ny + new_h,
            };
            prefs.record_from_rects(next_sr, or);
        }
        unsafe {
            let _ = SetWindowPos(
                self.hwnd,
                Some(HWND_TOPMOST),
                nx,
                ny,
                new_w,
                new_h,
                SWP_NOACTIVATE,
            );
        }
        self.rect()
    }
}

#[derive(Debug, Clone, Copy)]
pub struct OrcaVisibility {
    pub window_focused: bool,
    pub in_capture_overlay: bool,
    pub is_secondary_window: bool,
    pub target_hwnd: Option<HWND>,
}

/// Tracks Orca's main and popped-out workspace windows, including screenshot-overlay passthrough.
pub struct OrcaWindowTracker {
    self_pid: u32,
    main_hwnd: Option<HWND>,
    active_hwnd: Option<HWND>,
    orca_pid: u32,
    last_lookup: Instant,
}

impl OrcaWindowTracker {
    pub fn new(self_pid: u32) -> Self {
        let mut tracker = Self {
            self_pid,
            main_hwnd: None,
            active_hwnd: None,
            orca_pid: 0,
            last_lookup: Instant::now() - Duration::from_secs(10),
        };
        tracker.refresh_binding_if_needed(true);
        tracker
    }

    pub fn active_target(&self) -> Option<(HWND, u32)> {
        self.active_hwnd.map(|h| (h, self.orca_pid))
    }

    fn inspect_orca_top_window(hwnd: HWND, self_pid: u32, known_orca_pid: u32) -> Option<u32> {
        unsafe {
            if !IsWindowVisible(hwnd).as_bool() {
                return None;
            }
            let mut pid = 0u32;
            GetWindowThreadProcessId(hwnd, Some(&mut pid));
            if pid == self_pid || pid == 0 {
                return None;
            }
            if let Ok(owner) = GetWindow(hwnd, GW_OWNER) {
                if !owner.is_invalid() {
                    return None;
                }
            }
            if read_class_name(hwnd) != "Chrome_WidgetWin_1" {
                return None;
            }
            let title = read_window_title(hwnd);
            if title.starts_with("DevTools") {
                return None;
            }
            let title_matches = title == "Orca"
                || title.ends_with(" - Orca")
                || title.ends_with(" — Orca")
                || (known_orca_pid != 0 && pid == known_orca_pid && !title.is_empty());
            if !title_matches {
                return None;
            }
            let mut r = RECT::default();
            if GetWindowRect(hwnd, &mut r).is_ok()
                && (r.right - r.left) > 300
                && (r.bottom - r.top) > 200
            {
                return Some(pid);
            }
            None
        }
    }

    fn find_any_orca_window(self_pid: u32) -> Option<(HWND, u32)> {
        struct Ctx {
            self_pid: u32,
            best: Option<(HWND, u32, i64)>,
        }
        unsafe extern "system" fn enum_proc(hwnd: HWND, lparam: LPARAM) -> windows::core::BOOL {
            let ctx = &mut *(lparam.0 as *mut Ctx);
            if let Some(pid) = OrcaWindowTracker::inspect_orca_top_window(hwnd, ctx.self_pid, 0) {
                let mut r = RECT::default();
                let area = if GetWindowRect(hwnd, &mut r).is_ok() {
                    (r.right - r.left) as i64 * (r.bottom - r.top) as i64
                } else {
                    0
                };
                // Prefer the largest Orca window as initial main window.
                if ctx.best.map(|(_, _, a)| area > a).unwrap_or(true) {
                    ctx.best = Some((hwnd, pid, area));
                }
            }
            true.into()
        }
        let mut ctx = Ctx {
            self_pid,
            best: None,
        };
        unsafe {
            let _ = EnumWindows(Some(enum_proc), LPARAM(&mut ctx as *mut _ as isize));
        }
        ctx.best.map(|(h, p, _)| (h, p))
    }

    pub fn refresh_binding_if_needed(&mut self, force: bool) -> bool {
        let dead = self
            .active_hwnd
            .map(|h| unsafe { !IsWindow(Some(h)).as_bool() })
            .unwrap_or(true);
        if !force && !dead {
            return false;
        }
        if !force && self.last_lookup.elapsed() < Duration::from_secs(1) {
            return false;
        }
        self.last_lookup = Instant::now();
        if let Some((oh, op)) = Self::find_any_orca_window(self.self_pid) {
            if self
                .main_hwnd
                .map(|mh| unsafe { !IsWindow(Some(mh)).as_bool() })
                .unwrap_or(true)
            {
                self.main_hwnd = Some(oh);
            }
            self.active_hwnd = Some(oh);
            self.orca_pid = op;
            if !force {
                eprintln!("[live2d-shell] rebound to Orca hwnd={oh:?} pid={op}");
            }
            return true;
        }
        false
    }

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

    pub fn evaluate(&mut self, self_hwnd: HWND, was_shown: bool) -> OrcaVisibility {
        self.refresh_binding_if_needed(false);

        unsafe {
            let fg = GetForegroundWindow();
            // Dynamically follow popped-out secondary Orca workspace windows when focused.
            if !fg.is_invalid() && Some(fg) != self.active_hwnd && fg != self_hwnd {
                if let Some(pid) =
                    Self::inspect_orca_top_window(fg, self.self_pid, self.orca_pid)
                {
                    if self
                        .main_hwnd
                        .map(|mh| !IsWindow(Some(mh)).as_bool())
                        .unwrap_or(true)
                    {
                        self.main_hwnd = Some(fg);
                    }
                    self.active_hwnd = Some(fg);
                    self.orca_pid = pid;
                }
            }

            let Some(orca_hwnd) = self.active_hwnd else {
                return OrcaVisibility {
                    window_focused: false,
                    in_capture_overlay: false,
                    is_secondary_window: false,
                    target_hwnd: None,
                };
            };

            if !IsWindow(Some(orca_hwnd)).as_bool()
                || !IsWindowVisible(orca_hwnd).as_bool()
                || IsIconic(orca_hwnd).as_bool()
            {
                return OrcaVisibility {
                    window_focused: false,
                    in_capture_overlay: false,
                    is_secondary_window: false,
                    target_hwnd: Some(orca_hwnd),
                };
            }

            let is_secondary = self
                .main_hwnd
                .map(|mh| mh != orca_hwnd && IsWindow(Some(mh)).as_bool())
                .unwrap_or(false);

            if fg.is_invalid() {
                return OrcaVisibility {
                    window_focused: was_shown,
                    in_capture_overlay: was_shown,
                    is_secondary_window: is_secondary,
                    target_hwnd: Some(orca_hwnd),
                };
            }

            if fg == orca_hwnd || fg == self_hwnd {
                return OrcaVisibility {
                    window_focused: true,
                    in_capture_overlay: false,
                    is_secondary_window: is_secondary,
                    target_hwnd: Some(orca_hwnd),
                };
            }

            let mut fg_pid = 0u32;
            GetWindowThreadProcessId(fg, Some(&mut fg_pid));
            if fg_pid == self.orca_pid || fg_pid == self.self_pid {
                return OrcaVisibility {
                    window_focused: true,
                    in_capture_overlay: false,
                    is_secondary_window: is_secondary,
                    target_hwnd: Some(orca_hwnd),
                };
            }

            if was_shown && Self::is_transient_capture_overlay(fg, fg_pid) {
                return OrcaVisibility {
                    window_focused: true,
                    in_capture_overlay: true,
                    is_secondary_window: is_secondary,
                    target_hwnd: Some(orca_hwnd),
                };
            }

            OrcaVisibility {
                window_focused: false,
                in_capture_overlay: false,
                is_secondary_window: is_secondary,
                target_hwnd: Some(orca_hwnd),
            }
        }
    }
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

/// Tracks Orca's active top-level view (`terminal` workspace view vs `settings`/`plugins`/etc.).
pub struct OrcaViewTracker {
    data_dir: Option<PathBuf>,
    index_mtime: Option<SystemTime>,
    active_profile_id: String,
    view_mtime: Option<SystemTime>,
    active_view: String,
    last_check: Instant,
}

impl OrcaViewTracker {
    pub fn new(data_dir: Option<PathBuf>) -> Self {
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

    pub fn is_workspace_view(&mut self) -> bool {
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
