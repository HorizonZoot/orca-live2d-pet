mod app;
mod config;
mod mouse_hook;
mod protocol;
mod win32_window;

use app::PetShellApplication;
use config::CliConfig;
use windows::Win32::UI::HiDpi::{
    DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2, SetProcessDpiAwarenessContext,
};

fn main() {
    unsafe {
        let _ = SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
    }
    let cfg = CliConfig::from_env();
    let (event_loop, mut app) = PetShellApplication::build(cfg);
    event_loop.run(move |event, _, control_flow| {
        app.handle_event(event, control_flow);
    });
}
