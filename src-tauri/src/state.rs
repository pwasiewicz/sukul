use std::collections::HashMap;
use std::sync::Arc;
use tokio::sync::Mutex;

use crate::db::DatabaseBackend;
use crate::ssh_tunnel::SshTunnel;

/// Skad polaczenie powstalo - dla narzedzi zewnetrznych (pg_dump), ktore lacza sie
/// same: oryginalny connection string (przed przepisaniem na tunel).
pub struct ConnectionSource {
    pub connection_string: String,
}

pub struct AppState {
    pub connections: Arc<Mutex<HashMap<String, Arc<dyn DatabaseBackend>>>>,
    pub tunnels: Arc<Mutex<HashMap<String, SshTunnel>>>,
    pub sources: Arc<Mutex<HashMap<String, ConnectionSource>>>,
    /// Trwajace backupy (pg_dump): `dump_id` → sygnal przerwania.
    pub dumps: Arc<Mutex<HashMap<String, tokio::sync::oneshot::Sender<()>>>>,
}

impl AppState {
    pub fn new() -> Self {
        AppState {
            connections: Arc::new(Mutex::new(HashMap::new())),
            tunnels: Arc::new(Mutex::new(HashMap::new())),
            sources: Arc::new(Mutex::new(HashMap::new())),
            dumps: Arc::new(Mutex::new(HashMap::new())),
        }
    }
}
