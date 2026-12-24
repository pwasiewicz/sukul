mod commands;
mod db;
mod dump;
mod version;
mod scriptgen;
mod sqlgen;
mod ssh_tunnel;
mod state;

use state::AppState;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // Set WebView2 heap limit before initialization (more reliable than additionalBrowserArgs)
    #[cfg(target_os = "windows")]
    unsafe {
        std::env::set_var(
            "WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS",
            "--js-flags=--max-old-space-size=4096 --disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection",
        );
    }

    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .manage(AppState::new())
        .invoke_handler(tauri::generate_handler![
            commands::connection::test_connection,
            commands::connection::connect,
            commands::connection::disconnect,
            commands::query::execute_query,
            commands::query::cancel_query,
            commands::query::close_query_session,
            commands::query::end_transaction,
            commands::query::get_transaction_status,
            commands::query::explain_query,
            commands::schema::get_databases,
            commands::schema::get_schemas,
            commands::schema::get_tables,
            commands::schema::get_table_details,
            commands::schema::get_routines,
            commands::schema::get_object_index,
            commands::schema::get_routine_definition,
            commands::schema::get_foreign_keys,
            commands::schema::get_schema_columns,
            commands::schema::build_select_query,
            commands::schema::drop_database,
            commands::schema::rename_database,
            commands::schema::script_object,
            commands::schema::script_table_child,
            commands::security::security_list,
            commands::security::security_load,
            commands::security::security_script,
            commands::security::security_apply,
            commands::security::security_drop,
            commands::security::security_script_object,
            commands::activity::server_activity,
            commands::activity::session_query,
            commands::activity::end_server_session,
            commands::activity::close_server_activity,
            commands::restore::restore_server_info,
            commands::restore::restore_list_dir,
            commands::restore::restore_read_headers,
            commands::restore::restore_read_files,
            commands::restore::restore_target_info,
            commands::restore::build_restore_script,
            commands::restore::restore_database,
            commands::backup::dump_setup,
            commands::backup::dump_probe,
            commands::backup::dump_stats,
            commands::backup::dump_database,
            commands::backup::cancel_dump,
            commands::workspace::load_workspace,
            commands::workspace::save_workspace,
            commands::export::write_file,
            commands::export::write_file_raw,
            commands::export::read_file,
            commands::export::read_file_raw,
            commands::export::file_size,
            commands::export::generate_insert_sql,
            commands::export::export_xlsx,
            commands::import::import_dbeaver,
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
