pub mod cli_builder;
pub mod commands;
pub mod models;
pub mod telemetry;

use commands::ProcessManager;
use tauri::{Manager, WindowEvent};

pub fn run() {
    let process_manager = ProcessManager::default();

    tauri::Builder::default()
        .plugin(tauri_plugin_shell::init())
        .plugin(tauri_plugin_dialog::init())
        .manage(process_manager)
        .on_window_event(|window, event| {
            if matches!(event, WindowEvent::Destroyed) {
                let manager = window.app_handle().state::<ProcessManager>();
                let _ = manager.cancel_current();
            }
        })
        .invoke_handler(tauri::generate_handler![
            commands::check_sidecars,
            commands::preview_cli,
            commands::reveal_in_explorer,
            commands::probe_video,
            commands::estimate_size,
            commands::run_encode,
            commands::cancel_encode,
        ])
        .run(tauri::generate_context!())
        .expect("error while running rigaya-nvencc-ui tauri application");
}
