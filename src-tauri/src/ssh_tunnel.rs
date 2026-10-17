use std::path::{Path, PathBuf};
use std::sync::Arc;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;
use tokio::sync::Notify;

use crate::db::types::{DbError, SshAuthMethod, SshTunnelConfig};

/// Weryfikacja klucza hosta jak `ssh -o StrictHostKeyChecking=accept-new`:
/// - klucz znany z `~/.ssh/known_hosts` albo z known_hosts aplikacji -> OK
/// - klucz inny niz zapisany -> odmowa (mozliwy MITM)
/// - host nieznany -> zapamietaj w known_hosts aplikacji (TOFU) i polacz
///
/// `~/.ssh/known_hosts` jest tylko czytany, nigdy modyfikowany.
struct ClientHandler {
    host: String,
    port: u16,
    app_known_hosts: PathBuf,
    rejection: Arc<std::sync::Mutex<Option<String>>>,
}

#[async_trait::async_trait]
impl russh::client::Handler for ClientHandler {
    type Error = russh::Error;

    async fn check_server_key(
        &mut self,
        server_public_key: &russh_keys::key::PublicKey,
    ) -> Result<bool, Self::Error> {
        let mut files = Vec::new();
        if let Some(home) = home_dir() {
            files.push(home.join(".ssh").join("known_hosts"));
        }
        files.push(self.app_known_hosts.clone());

        for file in files.iter().filter(|f| f.exists()) {
            match russh_keys::check_known_hosts_path(&self.host, self.port, server_public_key, file) {
                Ok(true) => return Ok(true),
                Ok(false) => {}
                Err(russh_keys::Error::KeyChanged { line }) => {
                    let msg = format!(
                        "SSH host key for {}:{} has CHANGED (does not match {}:{}). \
                         Possible man-in-the-middle attack. If the server key was legitimately \
                         rotated, remove that line and connect again.",
                        self.host,
                        self.port,
                        file.display(),
                        line
                    );
                    log::error!("{}", msg);
                    *self.rejection.lock().unwrap() = Some(msg);
                    return Ok(false);
                }
                Err(e) => log::warn!("Failed to read {}: {}", file.display(), e),
            }
        }

        log::info!(
            "SSH: new host {}:{} ({}), saving to {}",
            self.host,
            self.port,
            server_public_key.fingerprint(),
            self.app_known_hosts.display()
        );
        if let Err(e) =
            russh_keys::known_hosts::learn_known_hosts_path(&self.host, self.port, server_public_key, &self.app_known_hosts)
        {
            log::warn!("Failed to save host key: {}", e);
        }
        Ok(true)
    }
}

fn home_dir() -> Option<PathBuf> {
    std::env::var_os(if cfg!(windows) { "USERPROFILE" } else { "HOME" }).map(PathBuf::from)
}

/// `~/.ssh/id_ed25519` -> `/home/user/.ssh/id_ed25519`
fn expand_tilde(path: &str) -> PathBuf {
    if let Some(rest) = path.strip_prefix("~/").or_else(|| path.strip_prefix("~\\")) {
        if let Some(home) = home_dir() {
            return home.join(rest);
        }
    }
    PathBuf::from(path)
}

pub struct SshTunnel {
    shutdown: Arc<Notify>,
    task: tokio::task::JoinHandle<()>,
    pub local_port: u16,
}

impl SshTunnel {
    pub async fn start(
        config: &SshTunnelConfig,
        remote_host: &str,
        remote_port: u16,
        app_known_hosts: &Path,
    ) -> Result<SshTunnel, DbError> {
        // Connect SSH
        let ssh_config = Arc::new(russh::client::Config::default());
        let rejection = Arc::new(std::sync::Mutex::new(None));
        let handler = ClientHandler {
            host: config.ssh_host.clone(),
            port: config.ssh_port,
            app_known_hosts: app_known_hosts.to_path_buf(),
            rejection: rejection.clone(),
        };
        let addr = format!("{}:{}", config.ssh_host, config.ssh_port);

        let mut session = russh::client::connect(ssh_config, &addr, handler)
            .await
            .map_err(|e| {
                let msg = rejection
                    .lock()
                    .unwrap()
                    .take()
                    .unwrap_or_else(|| format!("SSH connect failed: {}", e));
                DbError::from(msg)
            })?;

        // Authenticate
        let authenticated = match &config.auth_method {
            SshAuthMethod::Password { password } => {
                session
                    .authenticate_password(&config.ssh_username, password)
                    .await
                    .map_err(|e| DbError::from(format!("SSH auth failed: {}", e)))?
            }
            SshAuthMethod::KeyFile {
                key_path,
                passphrase,
            } => {
                let key_path = expand_tilde(key_path);
                let passphrase = passphrase.as_deref().filter(|p| !p.is_empty());
                let key = russh_keys::load_secret_key(&key_path, passphrase).map_err(|e| {
                    DbError::from(format!("SSH key load failed ({}): {}", key_path.display(), e))
                })?;
                session
                    .authenticate_publickey(&config.ssh_username, Arc::new(key))
                    .await
                    .map_err(|e| DbError::from(format!("SSH auth failed: {}", e)))?
            }
        };

        if !authenticated {
            return Err(DbError::from("SSH authentication failed".to_string()));
        }

        let session = Arc::new(session);

        // Bind local port
        let listener = TcpListener::bind("127.0.0.1:0")
            .await
            .map_err(|e| DbError::from(format!("Failed to bind local port: {}", e)))?;
        let local_port = listener
            .local_addr()
            .map_err(|e| DbError::from(format!("Failed to get local addr: {}", e)))?
            .port();

        let shutdown = Arc::new(Notify::new());
        let shutdown_clone = shutdown.clone();
        let remote_host = remote_host.to_string();

        let task = tokio::spawn(async move {
            loop {
                tokio::select! {
                    _ = shutdown_clone.notified() => break,
                    accept_result = listener.accept() => {
                        let (local_stream, _) = match accept_result {
                            Ok(v) => v,
                            Err(e) => {
                                log::warn!("SSH tunnel accept failed: {}", e);
                                continue;
                            }
                        };

                        let session = session.clone();
                        let rh = remote_host.clone();
                        let shutdown = shutdown_clone.clone();

                        tokio::spawn(async move {
                            let channel = match session
                                .channel_open_direct_tcpip(&rh, remote_port as u32, "127.0.0.1", 0)
                                .await
                            {
                                Ok(ch) => ch,
                                Err(e) => {
                                    log::warn!("SSH direct-tcpip to {}:{} failed: {}", rh, remote_port, e);
                                    return;
                                }
                            };

                            let (mut local_read, mut local_write) = tokio::io::split(local_stream);
                            let mut channel_stream = channel.into_stream();

                            let shutdown2 = shutdown.clone();
                            tokio::select! {
                                _ = shutdown2.notified() => {},
                                _ = async {
                                    let mut buf_local = vec![0u8; 8192];
                                    let mut buf_remote = vec![0u8; 8192];
                                    loop {
                                        tokio::select! {
                                            result = local_read.read(&mut buf_local) => {
                                                match result {
                                                    Ok(0) | Err(_) => break,
                                                    Ok(n) => {
                                                        if channel_stream.write_all(&buf_local[..n]).await.is_err() {
                                                            break;
                                                        }
                                                    }
                                                }
                                            }
                                            result = channel_stream.read(&mut buf_remote) => {
                                                match result {
                                                    Ok(0) | Err(_) => break,
                                                    Ok(n) => {
                                                        if local_write.write_all(&buf_remote[..n]).await.is_err() {
                                                            break;
                                                        }
                                                    }
                                                }
                                            }
                                        }
                                    }
                                } => {}
                            }
                        });
                    }
                }
            }
        });

        Ok(SshTunnel {
            shutdown,
            task,
            local_port,
        })
    }

    pub fn stop(self) {
        drop(self);
    }
}

/// Tunel zamyka sie przy kazdym dropie - takze gdy polaczenie z baza sie nie uda
/// i tunel wypada ze scope'u przez `?` (wczesniej listener i sesja SSH zostawaly).
impl Drop for SshTunnel {
    fn drop(&mut self) {
        self.shutdown.notify_waiters();
        self.task.abort();
    }
}
