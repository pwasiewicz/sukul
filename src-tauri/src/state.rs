use std::collections::HashMap;
use std::sync::Arc;
use tokio::sync::Mutex;

use crate::db::types::DbError;
use crate::db::DatabaseBackend;
use crate::dump::DumpToolCache;
use crate::ssh_tunnel::SshTunnel;

/// Skad polaczenie powstalo - dla narzedzi zewnetrznych (pg_dump), ktore lacza sie
/// same: oryginalny connection string (przed przepisaniem na tunel) i port tunelu.
#[derive(Clone)]
pub struct ConnectionSource {
    pub connection_string: String,
    /// Lokalny port tunelu SSH, jesli polaczenie idzie przez tunel.
    pub tunnel_port: Option<u16>,
}

/// Otwarte polaczenie: backend, zrodlo i tunel zyja i gina razem (jeden wpis, jeden lock).
pub struct Connection {
    pub backend: Arc<dyn DatabaseBackend>,
    pub source: ConnectionSource,
    /// Zamykany przy dropie wpisu.
    pub tunnel: Option<SshTunnel>,
}

impl Connection {
    pub fn new(backend: Arc<dyn DatabaseBackend>, connection_string: String, tunnel: Option<SshTunnel>) -> Self {
        let tunnel_port = tunnel.as_ref().map(|t| t.local_port);
        Connection { backend, source: ConnectionSource { connection_string, tunnel_port }, tunnel }
    }
}

pub struct AppState {
    pub connections: Arc<Mutex<HashMap<String, Connection>>>,
    /// Trwajace backupy: `dump_id` → sygnal przerwania.
    pub dumps: Arc<std::sync::Mutex<HashMap<String, tokio::sync::watch::Sender<bool>>>>,
    /// Wykryte narzedzia backupu per silnik (skan PATH i katalogow instalacji jest drogi).
    pub dump_tools: DumpToolCache,
}

fn not_connected(connection_id: &str) -> DbError {
    DbError::from(format!("No connection found: {}", connection_id))
}

impl AppState {
    pub fn new() -> Self {
        AppState {
            connections: Arc::new(Mutex::new(HashMap::new())),
            dumps: Arc::new(std::sync::Mutex::new(HashMap::new())),
            dump_tools: DumpToolCache::default(),
        }
    }

    /// Backend otwartego polaczenia.
    pub async fn backend(&self, connection_id: &str) -> Result<Arc<dyn DatabaseBackend>, DbError> {
        self.try_backend(connection_id).await.ok_or_else(|| not_connected(connection_id))
    }

    pub async fn try_backend(&self, connection_id: &str) -> Option<Arc<dyn DatabaseBackend>> {
        self.connections.lock().await.get(connection_id).map(|c| c.backend.clone())
    }

    /// Backend i zrodlo polaczenia w jednym odczycie.
    pub async fn backend_and_source(
        &self,
        connection_id: &str,
    ) -> Result<(Arc<dyn DatabaseBackend>, ConnectionSource), DbError> {
        self.connections
            .lock()
            .await
            .get(connection_id)
            .map(|c| (c.backend.clone(), c.source.clone()))
            .ok_or_else(|| not_connected(connection_id))
    }
}
