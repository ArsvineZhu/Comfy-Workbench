use tauri::WebviewWindow;
use windows::Win32::Graphics::Dwm::{
    DWMWA_TRANSITIONS_FORCEDISABLED, DwmFlush, DwmSetWindowAttribute,
};
use windows::core::BOOL;

pub(crate) struct Suspended<'a>(&'a WebviewWindow);

impl<'a> Suspended<'a> {
    pub(crate) fn new(window: &'a WebviewWindow) -> Result<Self, String> {
        set_disabled(window, true)?;
        Ok(Self(window))
    }
}

impl Drop for Suspended<'_> {
    fn drop(&mut self) {
        if let Err(error) = set_disabled(self.0, false) {
            eprintln!("Failed to restore window transitions: {error}");
        }
    }
}

fn set_disabled(window: &WebviewWindow, disabled: bool) -> Result<(), String> {
    let hwnd = window.hwnd().map_err(|error| error.to_string())?;
    let value = BOOL::from(disabled);
    // The window belongs to this process, and DWM expects a Win32 BOOL for this attribute.
    unsafe {
        DwmSetWindowAttribute(
            hwnd,
            DWMWA_TRANSITIONS_FORCEDISABLED,
            std::ptr::from_ref(&value).cast(),
            std::mem::size_of::<BOOL>() as u32,
        )
    }
    .map_err(|error| error.to_string())
}

pub(crate) fn wait_for_frame() -> Result<(), String> {
    unsafe { DwmFlush() }.map_err(|error| error.to_string())
}
