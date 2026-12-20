use crate::config::{ClickMode, UserEvent, now_epoch_ms};
use std::cell::RefCell;
use std::sync::atomic::{AtomicBool, AtomicI32, AtomicU32, AtomicU64, Ordering};
use tao::event_loop::EventLoopProxy;
use windows::Win32::Foundation::{LPARAM, LRESULT, RECT, WPARAM};
use windows::Win32::System::Threading::GetCurrentThreadId;
use windows::Win32::UI::Input::KeyboardAndMouse::{GetAsyncKeyState, VK_CONTROL};
use windows::Win32::UI::WindowsAndMessaging::{
    CallNextHookEx, DispatchMessageW, GetMessageW, MSG, MSLLHOOKSTRUCT, PostThreadMessageW,
    SetWindowsHookExW, TranslateMessage, UnhookWindowsHookEx, WH_MOUSE_LL, WM_LBUTTONDOWN,
    WM_MBUTTONDOWN, WM_MOUSEWHEEL, WM_QUIT, WM_RBUTTONDOWN,
};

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

/// RAII/OOP controller encapsulating the global `WH_MOUSE_LL` hook thread and shared atomics.
pub struct MouseWheelHook;

impl MouseWheelHook {
    pub fn new(initial_mode: ClickMode) -> Self {
        Self::set_click_mode_static(initial_mode);
        Self
    }

    fn set_click_mode_static(mode: ClickMode) {
        HOOK_MODE_IS_ALWAYS.store(mode == ClickMode::Always, Ordering::Relaxed);
        HOOK_MODE_IS_NEVER.store(mode == ClickMode::Never, Ordering::Relaxed);
    }

    pub fn spawn(&self, proxy: EventLoopProxy<UserEvent>) {
        std::thread::spawn(move || unsafe {
            TL_HOOK_PROXY.with(|slot| {
                *slot.borrow_mut() = Some(proxy);
            });
            let tid = GetCurrentThreadId();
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

    pub fn set_active(&self, active: bool) {
        HOOK_ACTIVE.store(active, Ordering::Relaxed);
    }

    pub fn set_hover_hit(&self, hit: bool) {
        HOOK_LAST_HOVER_HIT.store(hit, Ordering::Relaxed);
    }

    pub fn set_menu_open(&self, open: bool) {
        HOOK_MENU_OPEN.store(open, Ordering::Relaxed);
    }

    pub fn set_click_mode(&self, mode: ClickMode) {
        Self::set_click_mode_static(mode);
    }

    pub fn update_rect(&self, sr: Option<RECT>) {
        if let Some(r) = sr {
            HOOK_RECT_L.store(r.left, Ordering::Relaxed);
            HOOK_RECT_T.store(r.top, Ordering::Relaxed);
            HOOK_RECT_R.store(r.right, Ordering::Relaxed);
            HOOK_RECT_B.store(r.bottom, Ordering::Relaxed);
        }
    }

    pub fn shutdown(&self) {
        HOOK_ACTIVE.store(false, Ordering::Relaxed);
        let tid = HOOK_THREAD_ID.swap(0, Ordering::AcqRel);
        if tid != 0 {
            unsafe {
                let _ = PostThreadMessageW(tid, WM_QUIT, WPARAM(0), LPARAM(0));
            }
        }
    }
}

impl Drop for MouseWheelHook {
    fn drop(&mut self) {
        self.shutdown();
    }
}
