pub mod cli_builder;
pub mod commands;
pub mod models;
pub mod streamer;
pub mod telemetry;

use commands::{PreviewStore, ProcessManager};
use streamer::LocalMediaServer;
use tauri::{Manager, WindowEvent};

pub fn run() {
    let process_manager = ProcessManager::default();
    let preview_store = PreviewStore::default();

    tauri::Builder::default()
        .plugin(tauri_plugin_shell::init())
        .plugin(tauri_plugin_dialog::init())
        .setup(|app| {
            let media_server = LocalMediaServer::start_background();
            app.manage(media_server);
            Ok(())
        })
        .manage(process_manager)
        .manage(preview_store)
        .on_window_event(|window, event| {
            if matches!(event, WindowEvent::Destroyed) {
                let app = window.app_handle();
                let _ = app.state::<ProcessManager>().cancel_current();
                app.state::<PreviewStore>().cleanup_all();
            }
        })
        .invoke_handler(tauri::generate_handler![
            commands::check_sidecars,
            commands::preview_cli,
            commands::reveal_in_explorer,
            commands::open_in_default_player,
            commands::read_preview_video,
            commands::render_preview,
            commands::probe_video,
            commands::estimate_size,
            commands::run_encode,
            commands::cancel_encode,
        ])
        .run(tauri::generate_context!())
        .expect("error while running rigaya-nvencc-ui tauri application");
}
