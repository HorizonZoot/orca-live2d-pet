use crate::config::{
    ClickMode, CliConfig, ControlState, IpcCommand, MAX_ZOOM, MIN_ZOOM, PinPrefs,
    SHELL_WINDOW_TITLE, UiPrefs, UserEvent, ZOOM_STEP, now_epoch_ms,
};
use crate::mouse_hook::MouseWheelHook;
use crate::protocol::AssetProtocolServer;
use crate::win32_window::{
    OrcaViewTracker, OrcaWindowTracker, OverlayWindowController, SingleInstanceGuard,
    is_process_alive, physical_window_rect,
};
use std::fs;
use std::sync::Arc;
use std::time::{Duration, Instant};
use tao::dpi::LogicalSize;
use tao::event::{Event, StartCause, WindowEvent};
use tao::event_loop::{ControlFlow, EventLoop, EventLoopBuilder};
use tao::platform::windows::{WindowBuilderExtWindows, WindowExtWindows};
use tao::window::{Window, WindowBuilder};
use windows::Win32::Foundation::{HWND, POINT, RECT};
use windows::Win32::UI::Input::KeyboardAndMouse::{GetAsyncKeyState, VK_ESCAPE};
use windows::Win32::UI::WindowsAndMessaging::GetCursorPos;
use wry::{WebView, WebViewBuilder, WebViewExtWindows};

/// Main OOP application controller managing the overlay window, WebView2 bridge,
/// Orca tracking, smart pixel click-through, and zoom/anchor persistence.
pub struct PetShellApplication {
    cfg: CliConfig,
    window: Window,
    overlay: OverlayWindowController,
    webview: WebView,
    protocol_server: Arc<AssetProtocolServer>,
    hook: MouseWheelHook,
    orca_tracker: OrcaWindowTracker,
    view_tracker: OrcaViewTracker,

    prefs: UiPrefs,
    pin_prefs: PinPrefs,
    prefs_dirty_at: Option<Instant>,

    click_mode: ClickMode,
    is_click_through: bool,
    orca_only: bool,
    has_active_workspace: bool,
    orca_fg_focused: bool,
    is_shown: bool,
    menu_open: bool,

    last_dpi: u32,
    last_orca_hwnd: Option<HWND>,
    last_orca_rect: Option<RECT>,
    last_self_rect: Option<RECT>,
    cursor_was_inside: bool,
    dragging_until: Instant,

    last_state_raw: String,
    last_poll: Instant,
    last_cursor_tick: Instant,
    last_cursor_pt: (i32, i32),
    last_gaze_push: Instant,
    smoke_deadline: Option<Instant>,
}

impl PetShellApplication {
    pub fn build(cfg: CliConfig) -> (EventLoop<UserEvent>, Self) {
        let web_dir = fs::canonicalize(&cfg.web_dir).unwrap_or_else(|_| cfg.web_dir.clone());
        let self_pid = std::process::id();
        let mut prefs = UiPrefs::load(cfg.prefs_file.as_deref());
        let pin_prefs = PinPrefs::load(cfg.pin_file.as_deref());
        let zoom = prefs.zoom;

        eprintln!(
            "[live2d-shell] start web_dir={} state_file={:?} parent_pid={:?} smoke_test={} click_mode={:?} zoom={zoom:.2}",
            web_dir.display(),
            cfg.state_file,
            cfg.parent_pid,
            cfg.smoke_test,
            cfg.click_mode
        );

        let event_loop = EventLoopBuilder::<UserEvent>::with_user_event().build();
        let ipc_proxy = event_loop.create_proxy();
        let hook_proxy = event_loop.create_proxy();

        let init_w = (cfg.width * zoom).round().max(120.0);
        let init_h = (cfg.height * zoom).round().max(150.0);
        let window = WindowBuilder::new()
            .with_title(SHELL_WINDOW_TITLE)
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
        if !cfg.smoke_test {
            SingleInstanceGuard::close_previous_instances(hwnd);
        }

        let overlay = OverlayWindowController::new(hwnd);
        let click_mode = cfg.click_mode;
        let is_click_through = click_mode != ClickMode::Never;
        let last_dpi = overlay.dpi();
        overlay.apply_ex_style(is_click_through);

        let models_dir = cfg
            .models_dir
            .as_ref()
            .map(|d| fs::canonicalize(d).unwrap_or_else(|_| d.clone()));
        let custom_model_dir = cfg
            .custom_model_dir
            .as_ref()
            .map(|d| fs::canonicalize(d).unwrap_or_else(|_| d.clone()));
        let protocol_server = Arc::new(AssetProtocolServer::new(
            web_dir,
            models_dir,
            custom_model_dir,
        ));
        let proto_for_webview = Arc::clone(&protocol_server);
        let webview = WebViewBuilder::new()
            .with_transparent(true)
            .with_background_color((0, 0, 0, 0))
            .with_custom_protocol("live2d".into(), move |_id, request| {
                proto_for_webview.serve(request.uri().path())
            })
            .with_ipc_handler(move |req| {
                let _ = ipc_proxy.send_event(UserEvent::Ipc(req.body().to_string()));
            })
            .with_url("http://live2d.localhost/index.html")
            .build(&window)
            .expect("failed to build WebView2");

        let _ = webview.set_background_color((0, 0, 0, 0));
        let _controller = webview.controller();
        overlay.reassert_dwm_transparency();

        let hook = MouseWheelHook::new(click_mode);
        if !cfg.smoke_test {
            hook.spawn(hook_proxy);
        }

        let mut orca_tracker = OrcaWindowTracker::new(self_pid);
        let mut view_tracker = OrcaViewTracker::new(cfg.orca_data_dir.clone());
        let mut last_orca_hwnd = None;
        let mut last_orca_rect = None;
        let mut last_self_rect = None;
        let mut prefs_dirty_at = None;

        if let Some((oh, op)) = orca_tracker.active_target() {
            last_orca_hwnd = Some(oh);
            if let (Some(or), Some(sr)) = (physical_window_rect(oh), overlay.rect()) {
                let sw = sr.right - sr.left;
                let sh = sr.bottom - sr.top;
                let (nx, ny) = prefs.compute_clamped_position(sw, sh, or, last_dpi);
                if prefs.h_anchor.is_none() {
                    prefs.migrate_legacy_if_needed(nx, ny, sw, or);
                    prefs_dirty_at = Some(Instant::now());
                }
                overlay.set_position(nx, ny);
                last_orca_rect = Some(or);
                last_self_rect = overlay.rect();
                hook.update_rect(last_self_rect);
                eprintln!(
                    "[live2d-shell] bound to Orca hwnd={oh:?} pid={op} pos=({nx},{ny}) zoom={zoom:.2}"
                );
            }
        }

        let vis = orca_tracker.evaluate(hwnd, true);
        let initial_show = if cfg.smoke_test {
            true
        } else {
            vis.window_focused && (vis.is_secondary_window || view_tracker.is_workspace_view())
        };
        hook.set_active(initial_show);
        if !initial_show {
            overlay.set_visible(false, false);
        }

        let smoke_deadline = if cfg.smoke_test {
            Some(Instant::now() + Duration::from_secs(20))
        } else {
            None
        };

        let app = Self {
            cfg,
            window,
            overlay,
            webview,
            protocol_server,
            hook,
            orca_tracker,
            view_tracker,
            prefs,
            pin_prefs,
            prefs_dirty_at,
            click_mode,
            is_click_through,
            orca_only: true,
            has_active_workspace: true,
            orca_fg_focused: vis.window_focused,
            is_shown: initial_show,
            menu_open: false,
            last_dpi,
            last_orca_hwnd,
            last_orca_rect,
            last_self_rect,
            cursor_was_inside: false,
            dragging_until: Instant::now(),
            last_state_raw: String::new(),
            last_poll: Instant::now() - Duration::from_secs(10),
            last_cursor_tick: Instant::now() - Duration::from_secs(10),
            last_cursor_pt: (i32::MIN, i32::MIN),
            last_gaze_push: Instant::now() - Duration::from_secs(10),
            smoke_deadline,
        };
        (event_loop, app)
    }

    pub fn tick_interval(&self) -> Duration {
        let ms = if self.is_shown {
            33
        } else if self.orca_fg_focused {
            75
        } else {
            240
        };
        Duration::from_millis(ms)
    }

    fn flush_prefs_if_dirty(&mut self) {
        if let Some(dirty_at) = self.prefs_dirty_at {
            if dirty_at.elapsed() >= Duration::from_millis(400) {
                self.prefs_dirty_at = None;
                self.prefs.save(self.cfg.prefs_file.as_deref());
            }
        }
    }

    fn dismiss_menu_internal(&mut self) {
        if !self.menu_open {
            return;
        }
        self.menu_open = false;
        self.hook.set_menu_open(false);
        let _ = self
            .webview
            .evaluate_script("window.__closeContextMenu && window.__closeContextMenu();");
        if self.click_mode == ClickMode::Smart {
            self.cursor_was_inside = false;
            self.is_click_through = true;
            self.overlay.apply_ex_style(true);
        }
    }

    fn apply_zoom_delta(&mut self, steps: f64) {
        let next_zoom = (self.prefs.zoom * (1.0 + steps * ZOOM_STEP)).clamp(MIN_ZOOM, MAX_ZOOM);
        if (next_zoom - self.prefs.zoom).abs() <= 0.001 {
            return;
        }
        self.prefs.zoom = (next_zoom * 100.0).round() / 100.0;
        self.last_self_rect = self.overlay.apply_zoom(
            self.cfg.width,
            self.cfg.height,
            self.prefs.zoom,
            self.last_orca_rect,
            &mut self.prefs,
        );
        self.hook.update_rect(self.last_self_rect);
        self.prefs_dirty_at = Some(Instant::now());
        let pct = (self.prefs.zoom * 100.0).round() as i32;
        let js = format!(
            "window.__onZoomChanged && window.__onZoomChanged({:.3}, {pct});",
            self.prefs.zoom
        );
        let _ = self.webview.evaluate_script(&js);
    }

    fn sync_window_geometry(&mut self, orca_hwnd: HWND) {
        let (Some(or), Some(sr)) = (physical_window_rect(orca_hwnd), self.overlay.rect()) else {
            return;
        };
        let window_switched = self.last_orca_hwnd != Some(orca_hwnd);
        self.last_orca_hwnd = Some(orca_hwnd);

        let cur_dpi = self.overlay.dpi();
        if cur_dpi != self.last_dpi {
            self.last_dpi = cur_dpi;
            self.last_self_rect = self.overlay.apply_zoom(
                self.cfg.width,
                self.cfg.height,
                self.prefs.zoom,
                Some(or),
                &mut self.prefs,
            );
            self.hook.update_rect(self.last_self_rect);
            self.prefs_dirty_at = Some(Instant::now());
            return;
        }

        // Only update saved anchor when the user dragged the pet while the same Orca window stayed still.
        if !window_switched && self.last_orca_rect == Some(or) {
            if let Some(prev_sr) = self.last_self_rect {
                if prev_sr.left != sr.left || prev_sr.top != sr.top {
                    self.prefs.record_from_rects(sr, or);
                    self.prefs_dirty_at = Some(Instant::now());
                }
            }
        }

        if window_switched || self.last_orca_rect != Some(or) {
            let sw = sr.right - sr.left;
            let sh = sr.bottom - sr.top;
            let (nx, ny) = self.prefs.compute_clamped_position(sw, sh, or, cur_dpi);
            self.overlay.set_position(nx, ny);
            self.last_orca_rect = Some(or);
            self.last_self_rect = self.overlay.rect();
        } else {
            self.last_self_rect = Some(sr);
        }
        self.hook.update_rect(self.last_self_rect);
    }

    fn sync_cursor_gaze_and_hit(&mut self) {
        let mut pt = POINT::default();
        if unsafe { GetCursorPos(&mut pt) }.is_err() {
            return;
        }
        let moved = (pt.x, pt.y) != self.last_cursor_pt;
        if !moved && self.last_gaze_push.elapsed() < Duration::from_millis(120) {
            return;
        }
        self.last_cursor_pt = (pt.x, pt.y);
        self.last_gaze_push = Instant::now();

        let Some(sr) = self.last_self_rect.or_else(|| self.overlay.rect()) else {
            return;
        };
        let sw = (sr.right - sr.left).max(1) as f64;
        let sh = (sr.bottom - sr.top).max(1) as f64;
        let inside = pt.x >= sr.left && pt.x < sr.right && pt.y >= sr.top && pt.y < sr.bottom;
        let lx = (pt.x - sr.left) as f64 / sw;
        let ly = (pt.y - sr.top) as f64 / sh;
        let (_gx, _gy) = {
            let cx = (sr.left + sr.right) as f64 * 0.5;
            let cy = (sr.top + sr.bottom) as f64 * 0.48;
            let rx = (sw * 1.15).max(160.0);
            let ry = (sh * 1.05).max(160.0);
            (
                ((pt.x as f64 - cx) / rx).clamp(-1.0, 1.0),
                ((cy - pt.y as f64) / ry).clamp(-1.0, 1.0),
            )
        };
        let gx = _gx;
        let gy = _gy;

        if self.menu_open {
            if self.is_click_through {
                self.is_click_through = false;
                self.overlay.apply_ex_style(false);
            }
            let js = format!(
                "window.__onGlobalCursor && window.__onGlobalCursor({gx:.3},{gy:.3},{lx:.4},{ly:.4});"
            );
            let _ = self.webview.evaluate_script(&js);
        } else if self.click_mode == ClickMode::Smart && Instant::now() >= self.dragging_until {
            if inside {
                self.cursor_was_inside = true;
                let js = format!(
                    "window.__onGlobalCursor && window.__onGlobalCursor({gx:.3},{gy:.3},{lx:.4},{ly:.4});window.__probeHit && window.__probeHit({lx:.4},{ly:.4});"
                );
                let _ = self.webview.evaluate_script(&js);
            } else if self.cursor_was_inside {
                self.cursor_was_inside = false;
                self.hook.set_hover_hit(false);
                if !self.is_click_through {
                    self.is_click_through = true;
                    self.overlay.apply_ex_style(true);
                }
                let js = format!(
                    "window.__onCursorLeave && window.__onCursorLeave();window.__onGlobalCursor && window.__onGlobalCursor({gx:.3},{gy:.3},{lx:.4},{ly:.4});"
                );
                let _ = self.webview.evaluate_script(&js);
            } else {
                let js = format!(
                    "window.__onGlobalCursor && window.__onGlobalCursor({gx:.3},{gy:.3},{lx:.4},{ly:.4});"
                );
                let _ = self.webview.evaluate_script(&js);
            }
        } else {
            let js = format!(
                "window.__onGlobalCursor && window.__onGlobalCursor({gx:.3},{gy:.3},{lx:.4},{ly:.4});"
            );
            let _ = self.webview.evaluate_script(&js);
        }
    }

    fn poll_parent_and_state_file(&mut self) -> bool {
        if let Some(pid) = self.cfg.parent_pid {
            if !is_process_alive(pid) {
                eprintln!("[live2d-shell] parent pid {pid} exited; closing");
                self.hook.shutdown();
                return true;
            }
        }
        let Some(ref state_path) = self.cfg.state_file else {
            return false;
        };
        let Ok(raw) = fs::read_to_string(state_path) else {
            return false;
        };
        if raw == self.last_state_raw || raw.trim().is_empty() {
            return false;
        }
        let Ok(ctrl) = serde_json::from_str::<ControlState>(&raw) else {
            return false;
        };
        self.last_state_raw = raw.clone();
        if let Some(ref ws_id) = ctrl.workspace_id {
            self.has_active_workspace = !ws_id.is_empty();
        }
        if let Some(ref custom_dir) = ctrl.custom_model_dir {
            let next_dir = if custom_dir.trim().is_empty() {
                None
            } else {
                let p = std::path::PathBuf::from(custom_dir.trim());
                Some(fs::canonicalize(&p).unwrap_or(p))
            };
            self.protocol_server.set_custom_model_dir(next_dir);
        }
        let next_mode = ctrl.click_mode.unwrap_or_else(|| match ctrl.click_through {
            Some(true) => ClickMode::Always,
            Some(false) => ClickMode::Never,
            None => self.click_mode,
        });
        if next_mode != self.click_mode {
            self.click_mode = next_mode;
            self.hook.set_click_mode(self.click_mode);
            eprintln!("[live2d-shell] click_mode={:?}", self.click_mode);
            match self.click_mode {
                ClickMode::Always => {
                    self.dismiss_menu_internal();
                    self.is_click_through = true;
                    self.overlay.apply_ex_style(true);
                }
                ClickMode::Never => {
                    self.is_click_through = false;
                    self.overlay.apply_ex_style(false);
                }
                ClickMode::Smart => {
                    if !self.menu_open {
                        self.is_click_through = true;
                        self.overlay.apply_ex_style(true);
                    }
                }
            }
        }
        self.orca_only = ctrl.orca_only;
        if ctrl.visible == Some(false) {
            self.hook.shutdown();
            return true;
        }
        if let Ok(json_literal) = serde_json::to_string(&raw) {
            let script = format!(
                "window.__onOrcaState && window.__onOrcaState(JSON.parse({json_literal}));"
            );
            let _ = self.webview.evaluate_script(&script);
        }
        false
    }

    pub fn handle_event(&mut self, event: Event<'_, UserEvent>, control_flow: &mut ControlFlow) {
        *control_flow = ControlFlow::WaitUntil(Instant::now() + self.tick_interval());

        match event {
            Event::NewEvents(StartCause::ResumeTimeReached { .. }) | Event::MainEventsCleared => {
                if let Some(deadline) = self.smoke_deadline {
                    if Instant::now() >= deadline {
                        eprintln!("[live2d-shell] smoke-test timeout");
                        self.smoke_deadline = None;
                        std::process::exit(2);
                    }
                }

                self.flush_prefs_if_dirty();

                if self.last_cursor_tick.elapsed() >= self.tick_interval() {
                    self.last_cursor_tick = Instant::now();

                    let vis = if self.cfg.smoke_test || !self.orca_only {
                        crate::win32_window::OrcaVisibility {
                            window_focused: true,
                            in_capture_overlay: false,
                            is_secondary_window: false,
                            target_hwnd: self.orca_tracker.active_target().map(|(h, _)| h),
                        }
                    } else {
                        self.orca_tracker.evaluate(self.overlay.hwnd(), self.is_shown)
                    };
                    self.orca_fg_focused = vis.window_focused;

                    let in_workspace_page = self.cfg.smoke_test
                        || vis.is_secondary_window
                        || (self.view_tracker.is_workspace_view() && self.has_active_workspace);
                    let should_show = vis.window_focused && in_workspace_page;

                    if should_show != self.is_shown {
                        if should_show && !vis.in_capture_overlay {
                            if let Some(oh) = vis.target_hwnd {
                                self.sync_window_geometry(oh);
                            }
                        }
                        self.is_shown = should_show;
                        self.hook.set_active(self.is_shown);
                        self.overlay
                            .set_visible(self.is_shown, !vis.in_capture_overlay);
                        if self.is_shown {
                            let _ = self.webview.evaluate_script(
                                "window.__setPetActive && window.__setPetActive(true);",
                            );
                        } else {
                            self.menu_open = false;
                            self.hook.set_menu_open(false);
                            self.hook.set_hover_hit(false);
                            let _ = self.webview.evaluate_script(
                                "window.__setPetActive && window.__setPetActive(false);",
                            );
                        }
                    }

                    if self.menu_open {
                        let esc_down =
                            (unsafe { GetAsyncKeyState(VK_ESCAPE.0 as i32) } as u16 & 0x8000) != 0;
                        if esc_down {
                            self.dismiss_menu_internal();
                        }
                    }

                    if self.is_shown && !vis.in_capture_overlay {
                        if let Some(oh) = vis.target_hwnd {
                            self.sync_window_geometry(oh);
                        }
                        self.sync_cursor_gaze_and_hit();
                    }
                }

                if self.last_poll.elapsed() >= Duration::from_millis(300) {
                    self.last_poll = Instant::now();
                    if self.poll_parent_and_state_file() {
                        *control_flow = ControlFlow::Exit;
                    }
                }
            }
            Event::UserEvent(UserEvent::WheelZoom { steps }) => {
                self.apply_zoom_delta(steps);
            }
            Event::UserEvent(UserEvent::DismissMenu) => {
                self.dismiss_menu_internal();
            }
            Event::UserEvent(UserEvent::Ipc(body)) => {
                self.handle_ipc_command(&body, control_flow);
            }
            Event::WindowEvent {
                event: WindowEvent::CloseRequested,
                ..
            } => {
                self.hook.shutdown();
                *control_flow = ControlFlow::Exit;
            }
            _ => {}
        }
    }

    fn handle_ipc_command(&mut self, body: &str, control_flow: &mut ControlFlow) {
        match serde_json::from_str::<IpcCommand>(body) {
            Ok(IpcCommand::MenuState { open }) => {
                self.menu_open = open && self.click_mode != ClickMode::Always;
                self.hook.set_menu_open(self.menu_open);
                if self.menu_open {
                    if self.is_click_through {
                        self.is_click_through = false;
                        self.overlay.apply_ex_style(false);
                    }
                } else if self.click_mode == ClickMode::Smart {
                    self.cursor_was_inside = false;
                    self.hook.set_hover_hit(false);
                    if !self.is_click_through {
                        self.is_click_through = true;
                        self.overlay.apply_ex_style(true);
                    }
                }
            }
            Ok(IpcCommand::HitState { hit }) => {
                self.hook.set_hover_hit(hit);
                if self.click_mode == ClickMode::Smart
                    && !self.menu_open
                    && Instant::now() >= self.dragging_until
                {
                    let want_ct = !hit;
                    if want_ct != self.is_click_through {
                        self.is_click_through = want_ct;
                        self.overlay.apply_ex_style(self.is_click_through);
                    }
                }
            }
            Ok(IpcCommand::WheelZoom { delta }) => {
                let steps = if delta < 0.0 { 1.0 } else { -1.0 };
                self.apply_zoom_delta(steps);
            }
            Ok(IpcCommand::ResetZoom) => {
                if (self.prefs.zoom - 1.0).abs() > 0.001 {
                    self.prefs.zoom = 1.0;
                    self.last_self_rect = self.overlay.apply_zoom(
                        self.cfg.width,
                        self.cfg.height,
                        1.0,
                        self.last_orca_rect,
                        &mut self.prefs,
                    );
                    self.hook.update_rect(self.last_self_rect);
                    self.prefs_dirty_at = Some(Instant::now());
                    let _ = self.webview.evaluate_script(
                        "window.__onZoomChanged && window.__onZoomChanged(1.000, 100);",
                    );
                    eprintln!("[live2d-shell] zoom reset -> 1.00 (100%)");
                }
            }
            Ok(IpcCommand::SelectTarget { mode, session_id }) => {
                self.pin_prefs.mode = if mode == "session" && !session_id.is_empty() {
                    "session".into()
                } else {
                    "workspace".into()
                };
                self.pin_prefs.session_id = if self.pin_prefs.mode == "session" {
                    session_id
                } else {
                    String::new()
                };
                self.pin_prefs.save(self.cfg.pin_file.as_deref());
                eprintln!(
                    "[live2d-shell] select-target mode={} session={}",
                    self.pin_prefs.mode, self.pin_prefs.session_id
                );
            }
            Ok(IpcCommand::RefreshSessions) => {
                self.pin_prefs.refresh_nonce = now_epoch_ms();
                self.pin_prefs.save(self.cfg.pin_file.as_deref());
            }
            Ok(IpcCommand::StartDrag) => {
                if self.click_mode != ClickMode::Always {
                    if self.is_click_through {
                        self.is_click_through = false;
                        self.overlay.apply_ex_style(false);
                    }
                    self.dragging_until = Instant::now() + Duration::from_millis(600);
                    let _ = self.window.drag_window();
                }
            }
            Ok(IpcCommand::Log { level, message }) => {
                eprintln!("[live2d-web:{level}] {message}");
            }
            Ok(IpcCommand::ProbeResult { ok, detail }) => {
                let pct = (self.prefs.zoom * 100.0).round() as i32;
                let active_lit = if self.is_shown { "true" } else { "false" };
                let mut sync_js = format!(
                    "window.__syncZoomPct && window.__syncZoomPct({pct});window.__setPetActive && window.__setPetActive({active_lit});"
                );
                if !self.last_state_raw.is_empty() {
                    if let Ok(json_literal) = serde_json::to_string(&self.last_state_raw) {
                        sync_js.push_str(&format!(
                            "window.__onOrcaState && window.__onOrcaState(JSON.parse({json_literal}));"
                        ));
                    }
                }
                let _ = self.webview.evaluate_script(&sync_js);
                eprintln!("[live2d-shell] PROBE ok={ok} detail={detail}");
                if self.cfg.smoke_test {
                    std::process::exit(if ok { 0 } else { 1 });
                }
            }
            Ok(IpcCommand::Quit) => {
                self.hook.shutdown();
                *control_flow = ControlFlow::Exit;
            }
            Err(err) => {
                eprintln!("[live2d-shell] bad ipc payload: {err} raw={body}");
            }
        }
    }
}
