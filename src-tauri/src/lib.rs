mod clipboard;

use std::{
    fs,
    path::PathBuf,
    sync::Mutex,
};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager, State, WindowEvent};
use tauri_plugin_global_shortcut::{Code, Modifiers, ShortcutState};
use tauri_plugin_autostart::ManagerExt;

use clipboard::{
    start_listener, ClipboardCollections, ClipboardHistory, ClipboardSettings,
};

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct AppPreferences {
    close_behavior: String,
    background_monitoring: bool,
}

impl Default for AppPreferences {
    fn default() -> Self {
        Self {
            close_behavior: "hide".to_string(),
            background_monitoring: true,
        }
    }
}

fn preference_file_path(app: &AppHandle) -> Result<PathBuf, String> {
    let directory = app
        .path()
        .app_config_dir()
        .map_err(|error| format!("Could not locate the application config directory: {error}"))?;

    fs::create_dir_all(&directory)
        .map_err(|error| format!("Could not create the application config directory: {error}"))?;

    Ok(directory.join("preferences.json"))
}

fn load_app_preferences(app: &AppHandle) -> AppPreferences {
    let path = match preference_file_path(app) {
        Ok(path) => path,
        Err(error) => {
            eprintln!("[CLIP] {error}");
            return AppPreferences::default();
        }
    };

    let mut preferences = match fs::read_to_string(path) {
        Ok(contents) => match serde_json::from_str::<AppPreferences>(&contents) {
            Ok(preferences) => preferences,
            Err(error) => {
                eprintln!("[CLIP] Could not parse preferences; using defaults: {error}");
                AppPreferences::default()
            }
        },
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            AppPreferences::default()
        }
        Err(error) => {
            eprintln!("[CLIP] Could not read preferences; using defaults: {error}");
            AppPreferences::default()
        }
    };

    if !matches!(preferences.close_behavior.as_str(), "hide" | "exit") {
        preferences.close_behavior = "hide".to_string();
    }

    preferences
}

fn save_app_preferences(app: &AppHandle, preferences: &AppPreferences) -> Result<(), String> {
    let path = preference_file_path(app)?;
    let contents = serde_json::to_string_pretty(preferences)
        .map_err(|error| format!("Could not serialize preferences: {error}"))?;

    fs::write(path, contents)
        .map_err(|error| format!("Could not save preferences: {error}"))
}

fn clear_history_before_exit(app: &AppHandle) {
    let history = app.state::<Mutex<ClipboardHistory>>();

    if let Ok(mut history) = history.lock() {
        history.clear();
    }
}

fn focus_main_window(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        // A hidden or minimized window must be restored before it can receive focus.
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();

        if let Err(error) = app.emit("main-window-shown", ()) {
            eprintln!("[CLIP] Could not emit window-shown event: {error}");
        }
    }
}

#[tauri::command]
fn hide_main_window(app: AppHandle) -> Result<(), String> {
    let window = app
        .get_webview_window("main")
        .ok_or_else(|| "CLIP main window was not found".to_string())?;

    app.emit("main-window-hidden", ())
        .map_err(|error| error.to_string())?;

    window.hide().map_err(|error| error.to_string())
}

#[tauri::command]
fn exit_app(app: AppHandle) {
    // Clipboard history is deliberately volatile and is cleared before exit.
    clear_history_before_exit(&app);
    app.exit(0);
}

#[tauri::command]
fn get_app_preferences(
    preferences: State<'_, Mutex<AppPreferences>>,
) -> Result<AppPreferences, String> {
    preferences
        .lock()
        .map(|preferences| preferences.clone())
        .map_err(|_| "Application preferences are unavailable".to_string())
}

#[tauri::command]
fn set_app_preferences(
    app: AppHandle,
    close_behavior: String,
    background_monitoring: bool,
    preferences: State<'_, Mutex<AppPreferences>>,
    clipboard_settings: State<'_, Mutex<ClipboardSettings>>,
) -> Result<AppPreferences, String> {
    if !matches!(close_behavior.as_str(), "hide" | "exit") {
        return Err("Invalid close behaviour".to_string());
    }

    let updated = AppPreferences {
        close_behavior,
        background_monitoring,
    };

    // Persist only application preferences. Clipboard content is never written.
    save_app_preferences(&app, &updated)?;

    {
        let mut current = preferences
            .lock()
            .map_err(|_| "Application preferences are unavailable".to_string())?;
        *current = updated.clone();
    }

    {
        let mut clipboard = clipboard_settings
            .lock()
            .map_err(|_| "Clipboard settings are unavailable".to_string())?;
        clipboard.background_monitoring = updated.background_monitoring;
    }

    Ok(updated)
}

#[tauri::command]
fn get_start_with_windows(app: AppHandle) -> Result<bool, String> {
    app.autolaunch()
        .is_enabled()
        .map_err(|error| error.to_string())
}

#[tauri::command]
fn set_start_with_windows(app: AppHandle, enabled: bool) -> Result<(), String> {
    let manager = app.autolaunch();

    if enabled {
        manager.enable()
    } else {
        manager.disable()
    }
    .map_err(|error| error.to_string())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        // A second launch is forwarded to the running process.
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            focus_main_window(app);
        }))
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_autostart::init(
            tauri_plugin_autostart::MacosLauncher::LaunchAgent,
            None,
        ))
        .plugin(
            tauri_plugin_global_shortcut::Builder::new()
                .with_shortcut("CTRL+ALT+SPACE")
                .expect("Could not configure CLIP's default global shortcut")
                .with_handler(|app, shortcut, event| {
                    if event.state == ShortcutState::Pressed
                        && shortcut.matches(
                            Modifiers::CONTROL | Modifiers::ALT,
                            Code::Space,
                        )
                    {
                        focus_main_window(app);
                    }
                })
                .build(),
        )
        .manage(Mutex::new(ClipboardHistory::default()))
        .manage(Mutex::new(ClipboardCollections::default()))
        .manage(Mutex::new(ClipboardSettings::default()))
        .setup(|app| {
            let preferences = load_app_preferences(app.handle());
            let background_monitoring = preferences.background_monitoring;

            app.manage(Mutex::new(preferences));

            if let Ok(mut clipboard_settings) =
                app.state::<Mutex<ClipboardSettings>>().lock()
            {
                clipboard_settings.background_monitoring = background_monitoring;
            }

            start_listener(app.handle().clone());
            Ok(())
        })
        .on_window_event(|window, event| {
            if window.label() != "main" {
                return;
            }

            if let WindowEvent::CloseRequested { api, .. } = event {
                // We own the close behaviour. Prevent Tauri's default close.
                api.prevent_close();

                let app = window.app_handle();
                let close_behavior = app
                    .state::<Mutex<AppPreferences>>()
                    .lock()
                    .map(|preferences| preferences.close_behavior.clone())
                    .unwrap_or_else(|_| "hide".to_string());

                if close_behavior == "exit" {
                    clear_history_before_exit(app);
                    app.exit(0);
                } else {
                    if let Err(error) = app.emit("main-window-hidden", ()) {
                        eprintln!("[CLIP] Could not emit window-hidden event: {error}");
                    }
                    if let Err(error) = window.hide() {
                        eprintln!("[CLIP] Could not hide the main window: {error}");
                    }
                }
            }
        })
        .invoke_handler(tauri::generate_handler![
            // Commands defined in the clipboard module must be registered
            // with their module-qualified paths (Tauri v2 requirement).
            clipboard::get_clipboard_history,
            clipboard::get_clipboard_item,
            clipboard::search_clipboard_items,
            clipboard::delete_clipboard_item,
            clipboard::clear_clipboard_history,
            clipboard::toggle_clipboard_pin,
            clipboard::get_collections,
            clipboard::create_collection,
            clipboard::rename_collection,
            clipboard::delete_collection,
            clipboard::get_collection_items,
            clipboard::get_item_collections,
            clipboard::add_item_to_collection,
            clipboard::remove_item_from_collection,
            clipboard::get_advanced_capture_enabled,
            clipboard::set_advanced_capture_enabled,
            hide_main_window,
            exit_app,
            get_app_preferences,
            set_app_preferences,
            get_start_with_windows,
            set_start_with_windows
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
