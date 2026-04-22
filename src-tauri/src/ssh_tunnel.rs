use std::sync::Arc;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;
use tokio::sync::Notify;

use crate::db::types::{DbError, SshAuthMethod, SshTunnelConfig};

struct ClientHandler;

#[async_trait::async_trait]
impl russh::client::Handler for ClientHandler {
    type Error = russh::Error;

    async fn check_server_key(
        &mut self,
        _server_public_key: &russh_keys::key::PublicKey,
    ) -> Result<bool, Self::Error> {
        // Accept all host keys (like ssh -o StrictHostKeyChecking=no)
        Ok(true)
    }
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
    ) -> Result<SshTunnel, DbError> {
        // Connect SSH
        let ssh_config = Arc::new(russh::client::Config::default());
        let handler = ClientHandler;
        let addr = format!("{}:{}", config.ssh_host, config.ssh_port);

        let mut session = russh::client::connect(ssh_config, &addr, handler)
            .await
            .map_err(|e| DbError::from(format!("SSH connect failed: {}", e)))?;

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
                let key = if let Some(pass) = passphrase {
                    russh_keys::load_secret_key(key_path, Some(pass))
                        .map_err(|e| DbError::from(format!("SSH key load failed: {}", e)))?
                } else {
                    russh_keys::load_secret_key(key_path, None)
                        .map_err(|e| DbError::from(format!("SSH key load failed: {}", e)))?
                };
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
                            Err(_) => continue,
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
                                Err(_) => return,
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
        self.shutdown.notify_waiters();
        self.task.abort();
    }
}
