use std::collections::HashMap;
use std::sync::Arc;
use tokio::sync::Mutex;

use crate::db::DatabaseBackend;
use crate::ssh_tunnel::SshTunnel;

pub struct AppState {
    pub connections: Arc<Mutex<HashMap<String, Arc<dyn DatabaseBackend>>>>,
    pub tunnels: Arc<Mutex<HashMap<String, SshTunnel>>>,
}

impl AppState {
    pub fn new() -> Self {
        AppState {
            connections: Arc::new(Mutex::new(HashMap::new())),
            tunnels: Arc::new(Mutex::new(HashMap::new())),
        }
    }
}
