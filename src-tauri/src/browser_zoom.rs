use std::sync::{Mutex, OnceLock};
use tauri::{AppHandle, Emitter, Manager};

pub const ZOOM_LEVELS: [f64; 17] = [
    0.25, 0.33, 0.50, 0.67, 0.75, 0.80, 0.90, 1.00,
    1.10, 1.25, 1.50, 1.75, 2.00, 2.50, 3.00, 4.00, 5.00,
];
pub const MIN_ZOOM: f64 = 0.25;
pub const MAX_ZOOM: f64 = 5.00;
const EPSILON: f64 = 0.005;

#[derive(Clone, Copy, Debug, PartialEq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ZoomState {
    pub zoom: f64,
    pub percent: u32,
}

impl Default for ZoomState {
    fn default() -> Self {
        Self::from_factor(1.0)
    }
}

impl ZoomState {
    pub fn from_factor(factor: f64) -> Self {
        let zoom = clamp_zoom(factor);
        Self {
            zoom,
            percent: zoom_percent(zoom),
        }
    }
}

#[derive(Default)]
struct FocusTracker {
    focused_label: Option<String>,
    primary_label: Option<String>,
}

static FOCUS: OnceLock<Mutex<FocusTracker>> = OnceLock::new();

fn focus() -> &'static Mutex<FocusTracker> {
    FOCUS.get_or_init(Default::default)
}

pub fn clamp_zoom(factor: f64) -> f64 {
    if !factor.is_finite() {
        return 1.0;
    }
    factor.clamp(MIN_ZOOM, MAX_ZOOM)
}

pub fn zoom_percent(factor: f64) -> u32 {
    (clamp_zoom(factor) * 100.0).round() as u32
}

pub fn step_zoom(current: f64, direction: i32) -> f64 {
    let current = clamp_zoom(current);
    if direction == 0 {
        return 1.0;
    }
    if direction > 0 {
        ZOOM_LEVELS
            .iter()
            .copied()
            .find(|&level| level > current + EPSILON)
            .unwrap_or(MAX_ZOOM)
    } else {
        ZOOM_LEVELS
            .iter()
            .rev()
            .copied()
            .find(|&level| level < current - EPSILON)
            .unwrap_or(MIN_ZOOM)
    }
}

pub fn note_focus(label: &str) {
    focus().lock().unwrap().focused_label = Some(label.to_string());
}

pub fn note_active_layout(visible_labels: &[String], primary_label: Option<String>) {
    let mut tracker = focus().lock().unwrap();
    tracker.primary_label = primary_label;
    if let Some(current) = tracker.focused_label.as_ref() {
        if !visible_labels.iter().any(|label| label == current) {
            tracker.focused_label = tracker.primary_label.clone();
        }
    } else {
        tracker.focused_label = tracker.primary_label.clone();
    }
}

fn active_browser_label(app: &AppHandle) -> Option<String> {
    let visible: Vec<String> = {
        let registry = super::registry().lock().unwrap();
        registry
            .states
            .iter()
            .filter_map(|((tab_id, pane), state)| {
                state
                    .lock()
                    .unwrap()
                    .visible
                    .then(|| super::browser_label(tab_id, pane).ok())
                    .flatten()
            })
            .collect()
    };
    let tracker = focus().lock().unwrap();
    for candidate in [tracker.focused_label.as_ref(), tracker.primary_label.as_ref()]
        .into_iter()
        .flatten()
    {
        if visible.iter().any(|label| label == candidate) && app.get_webview(candidate).is_some() {
            return Some(candidate.clone());
        }
    }
    drop(tracker);
    visible
        .into_iter()
        .find(|label| app.get_webview(label).is_some())
        .or_else(|| {
            app.get_webview("browser-viewport-tab-1")
                .map(|_| "browser-viewport-tab-1".to_string())
        })
}

fn emit_zoom(app: &AppHandle, label: &str, state: ZoomState) {
    if active_browser_label(app).as_deref() == Some(label) {
        let _ = app.emit_to("main", "browser-zoom-changed", state);
        let _ = app.emit_to(crate::browser_settings::MENU, "browser-zoom-changed", state);
    }
}

pub fn install(app: &AppHandle, webview: &tauri::Webview) -> tauri::Result<()> {
    #[cfg(windows)]
    {
        let app = app.clone();
        let label = webview.label().to_string();
        webview.with_webview(move |platform| unsafe {
            use webview2_com::ZoomFactorChangedEventHandler;
            let controller = platform.controller();
            let handler = ZoomFactorChangedEventHandler::create(Box::new(move |sender, _| {
                if let Some(controller) = sender {
                    let mut factor = 1.0;
                    if controller.ZoomFactor(&mut factor).is_ok() {
                        emit_zoom(&app, &label, ZoomState::from_factor(factor));
                    }
                }
                Ok(())
            }));
            let mut token = 0;
            if let Err(error) = controller.add_ZoomFactorChanged(&handler, &mut token) {
                eprintln!("Unable to track browser zoom changes: {error}");
            }
        })?;
    }
    #[cfg(not(windows))]
    let _ = (app, webview);
    Ok(())
}

async fn read_zoom(webview: &tauri::Webview) -> Result<f64, String> {
    #[cfg(windows)]
    {
        let (send, receive) = std::sync::mpsc::channel();
        webview
            .with_webview(move |platform| unsafe {
                let mut factor = 1.0;
                let result = platform.controller().ZoomFactor(&mut factor).map(|_| factor);
                let _ = send.send(result.map_err(|e| e.to_string()));
            })
            .map_err(|e| e.to_string())?;
        tauri::async_runtime::spawn_blocking(move || {
            receive
                .recv_timeout(std::time::Duration::from_secs(5))
                .map_err(|_| "Browser zoom did not respond".to_string())?
        })
        .await
        .map_err(|e| e.to_string())?
    }
    #[cfg(not(windows))]
    {
        let _ = webview;
        Ok(1.0)
    }
}

async fn apply_zoom(webview: &tauri::Webview, factor: f64) -> Result<f64, String> {
    let target = clamp_zoom(factor);
    #[cfg(windows)]
    {
        let (send, receive) = std::sync::mpsc::channel();
        webview
            .with_webview(move |platform| unsafe {
                let controller = platform.controller();
                let result = controller.SetZoomFactor(target).and_then(|_| {
                    let mut actual = target;
                    let _ = controller.ZoomFactor(&mut actual);
                    Ok(actual)
                });
                let _ = send.send(result.map_err(|e| e.to_string()));
            })
            .map_err(|e| e.to_string())?;
        tauri::async_runtime::spawn_blocking(move || {
            receive
                .recv_timeout(std::time::Duration::from_secs(5))
                .map_err(|_| "Browser zoom did not respond".to_string())?
        })
        .await
        .map_err(|e| e.to_string())?
    }
    #[cfg(not(windows))]
    {
        let _ = webview;
        Ok(target)
    }
}

pub async fn step_for_webview(
    app: &AppHandle,
    webview: &tauri::Webview,
    action: &str,
) -> Result<ZoomState, String> {
    let direction = match action {
        "in" | "zoom-in" => 1,
        "out" | "zoom-out" => -1,
        "reset" | "zoom-reset" => 0,
        _ => return Err("Unknown zoom action".into()),
    };
    let current = read_zoom(webview).await?;
    let next = step_zoom(current, direction);
    let actual = apply_zoom(webview, next).await?;
    let state = ZoomState::from_factor(actual);
    emit_zoom(app, webview.label(), state);
    Ok(state)
}

fn authorize(webview: &tauri::Webview) -> Result<(), String> {
    if !matches!(webview.label(), "main" | crate::browser_settings::MENU) {
        return Err("Adjust zoom from AuraView".into());
    }
    Ok(())
}

#[tauri::command]
pub async fn get_browser_zoom(
    app: AppHandle,
    webview: tauri::Webview,
) -> Result<ZoomState, String> {
    authorize(&webview)?;
    let Some(label) = active_browser_label(&app) else {
        return Ok(ZoomState::default());
    };
    let Some(target) = app.get_webview(&label) else {
        return Ok(ZoomState::default());
    };
    Ok(ZoomState::from_factor(read_zoom(&target).await?))
}

#[tauri::command]
pub async fn set_browser_zoom(
    app: AppHandle,
    webview: tauri::Webview,
    action: String,
) -> Result<ZoomState, String> {
    authorize(&webview)?;
    let label = active_browser_label(&app).ok_or("No active browser page to zoom")?;
    let target = app.get_webview(&label).ok_or("Browser pane is not ready")?;
    step_for_webview(&app, &target, &action).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn zoom_steps_follow_standard_levels_and_respect_bounds_and_float_jitter() {
        assert_eq!(step_zoom(1.0, 1), 1.10);
        assert_eq!(step_zoom(1.10000002, 1), 1.25);
        assert_eq!(step_zoom(1.18, 1), 1.25);
        assert_eq!(step_zoom(1.18, -1), 1.10);
        assert_eq!(step_zoom(1.0, -1), 0.90);
        assert_eq!(step_zoom(0.90000001, -1), 0.80);
        assert_eq!(step_zoom(MAX_ZOOM, 1), MAX_ZOOM);
        assert_eq!(step_zoom(MIN_ZOOM, -1), MIN_ZOOM);
        assert_eq!(step_zoom(1.75, 0), 1.0);
        assert_eq!(step_zoom(f64::NAN, 1), 1.10);
        assert_eq!(zoom_percent(1.1000000238), 110);
        assert_eq!(zoom_percent(0.05), 25);
        assert_eq!(zoom_percent(10.0), 500);
        assert_eq!(ZoomState::from_factor(f64::INFINITY).percent, 100);
    }
}
