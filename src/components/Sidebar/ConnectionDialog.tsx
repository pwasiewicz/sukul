import { useState } from "react";
import { open } from "@tauri-apps/plugin-dialog";
import type { DatabaseEngine, SavedConnectionConfig, SshTunnelConfig } from "../../types/database";
import { useToast } from "../ToastHost";
import { testConnection } from "../../api/tauri";
import { useTauriCommand } from "../../hooks/useTauriCommand";
import { formatError, normalizeError } from "../../utils/errors";

interface ConnectionDialogProps {
  onSave: (config: SavedConnectionConfig) => void;
  onSaveAndConnect: (config: SavedConnectionConfig) => void;
  onClose: () => void;
  editingConnection?: SavedConnectionConfig;
}

const ENGINES: { value: DatabaseEngine; label: string; enabled: boolean }[] = [
  { value: "postgres", label: "PostgreSQL", enabled: true },
  { value: "mssql", label: "SQL Server", enabled: true },
  { value: "mysql", label: "MySQL", enabled: true },
];

const DEFAULT_CONN_STRINGS: Record<DatabaseEngine, string> = {
  postgres: "host=localhost port=5432 user=postgres password= dbname=postgres",
  mssql: "Server=tcp:localhost,1433;Database=master;User Id=sa;Password=;TrustServerCertificate=true;",
  mysql: "mysql://root:@localhost:3306/mysql",
};

const CONNECTION_HINTS: Record<DatabaseEngine, string> = {
  postgres: "PostgreSQL key=value format or postgresql:// URI",
  mssql: "ADO.NET format: Server=tcp:host,port;Database=db;User Id=user;Password=pass;",
  mysql: "MySQL URL format: mysql://user:pass@host:port/db",
};

export function ConnectionDialog({
  onSave,
  onSaveAndConnect,
  onClose,
  editingConnection,
}: ConnectionDialogProps) {
  const { showToast } = useToast();
  const { run } = useTauriCommand();
  const [engine, setEngine] = useState<DatabaseEngine>(
    editingConnection?.engine ?? "postgres"
  );
  const defaultEngine = editingConnection?.engine ?? "postgres";
  const [connectionString, setConnectionString] = useState(
    editingConnection?.connection_string ?? DEFAULT_CONN_STRINGS[defaultEngine]
  );
  const [displayName, setDisplayName] = useState(
    editingConnection?.display_name ?? ""
  );
  const [testing, setTesting] = useState(false);
  const [connecting, setConnecting] = useState(false);
  const [testResult, setTestResult] = useState<{ ok: boolean; message: string } | null>(null);
  const [error, setError] = useState<string | null>(null);

  // SSH Tunnel state
  const [sshEnabled, setSshEnabled] = useState(!!editingConnection?.ssh_tunnel);
  const [sshHost, setSshHost] = useState(editingConnection?.ssh_tunnel?.ssh_host ?? "");
  const [sshPort, setSshPort] = useState(editingConnection?.ssh_tunnel?.ssh_port ?? 22);
  const [sshUsername, setSshUsername] = useState(editingConnection?.ssh_tunnel?.ssh_username ?? "");
  const [sshAuthType, setSshAuthType] = useState<"Password" | "KeyFile">(
    editingConnection?.ssh_tunnel?.auth_method.type ?? "Password"
  );
  const [sshPassword, setSshPassword] = useState(
    editingConnection?.ssh_tunnel?.auth_method.type === "Password"
      ? editingConnection.ssh_tunnel.auth_method.password
      : ""
  );
  const [sshKeyPath, setSshKeyPath] = useState(
    editingConnection?.ssh_tunnel?.auth_method.type === "KeyFile"
      ? editingConnection.ssh_tunnel.auth_method.key_path
      : ""
  );
  const [sshPassphrase, setSshPassphrase] = useState(
    editingConnection?.ssh_tunnel?.auth_method.type === "KeyFile"
      ? editingConnection.ssh_tunnel.auth_method.passphrase ?? ""
      : ""
  );

  const buildSshConfig = (): SshTunnelConfig | undefined => {
    if (!sshEnabled) return undefined;
    return {
      ssh_host: sshHost,
      ssh_port: sshPort,
      ssh_username: sshUsername,
      auth_method: sshAuthType === "Password"
        ? { type: "Password" as const, password: sshPassword }
        : { type: "KeyFile" as const, key_path: sshKeyPath, passphrase: sshPassphrase || undefined },
    };
  };

  const handleTest = async () => {
    setTesting(true);
    setTestResult(null);
    setError(null);
    try {
      await run(
        "testConnection",
        () => testConnection(engine, connectionString, buildSshConfig() ?? null),
        {
          successMessage: "Connection successful!",
          toastOnSuccess: true,
        }
      );
      setTestResult({ ok: true, message: "Connection successful!" });
    } catch (e) {
      const msg = formatError(normalizeError(e, "Connection failed"));
      setTestResult({ ok: false, message: msg });
    } finally {
      setTesting(false);
    }
  };

  const buildConfig = (): SavedConnectionConfig => ({
    engine,
    connection_string: connectionString,
    display_name: displayName || `${engine}@${extractHost(connectionString)}`,
    ssh_tunnel: buildSshConfig(),
  });

  const handleSave = () => {
    onSave(buildConfig());
  };

  const handleSaveAndConnect = async () => {
    setConnecting(true);
    setError(null);
    try {
      const config = buildConfig();
      onSaveAndConnect(config);
      showToast("Connection saved.", "success");
    } catch (e) {
      const msg = formatError(normalizeError(e, "Failed to save connection"));
      setError(msg);
    } finally {
      setConnecting(false);
    }
  };

  return (
    <div className="fixed inset-0 bg-black/60 flex items-center justify-center z-50">
      <div className="bg-bg-secondary border border-border rounded-lg w-[500px] p-6 shadow-2xl">
        <h2 className="text-text-primary text-lg font-semibold mb-4">
          {editingConnection ? "Edit Connection" : "New Connection"}
        </h2>

        {/* Engine selector */}
        <div className="mb-4">
          <label className="block text-text-secondary text-sm mb-2">Database Engine</label>
          <div className="flex gap-3">
            {ENGINES.map((e) => (
              <button
                key={e.value}
                onClick={() => {
                  if (!e.enabled) return;
                  const oldDefault = DEFAULT_CONN_STRINGS[engine];
                  setEngine(e.value);
                  if (!editingConnection && (connectionString === oldDefault || connectionString === "")) {
                    setConnectionString(DEFAULT_CONN_STRINGS[e.value]);
                  }
                }}
                disabled={!e.enabled}
                className={`px-4 py-2 rounded text-sm border transition-colors cursor-pointer ${
                  engine === e.value
                    ? "border-accent bg-accent/20 text-accent"
                    : e.enabled
                      ? "border-border text-text-secondary hover:border-text-muted"
                      : "border-border text-text-muted opacity-50 cursor-not-allowed"
                }`}
              >
                {e.label}
              </button>
            ))}
          </div>
        </div>

        {/* Display name */}
        <div className="mb-4">
          <label className="block text-text-secondary text-sm mb-1">Display Name (optional)</label>
          <input
            type="text"
            value={displayName}
            onChange={(e) => setDisplayName(e.target.value)}
            placeholder="My Database"
            className="w-full px-3 py-2 bg-bg-primary border border-border rounded text-text-primary text-sm focus:border-accent focus:outline-none"
          />
        </div>

        {/* Connection string */}
        <div className="mb-4">
          <label className="block text-text-secondary text-sm mb-1">Connection String</label>
          <textarea
            value={connectionString}
            onChange={(e) => setConnectionString(e.target.value)}
            rows={3}
            className="w-full px-3 py-2 bg-bg-primary border border-border rounded text-text-primary text-sm font-mono focus:border-accent focus:outline-none resize-none"
            placeholder={DEFAULT_CONN_STRINGS[engine]}
          />
          <p className="text-text-muted text-xs mt-1">
            {CONNECTION_HINTS[engine]}
          </p>
        </div>

        {/* SSH Tunnel */}
        <div className="mb-4">
          <button
            type="button"
            onClick={() => setSshEnabled(!sshEnabled)}
            className="flex items-center gap-2 text-sm text-text-secondary hover:text-text-primary cursor-pointer"
          >
            <span className={`inline-block w-3 h-3 rounded border transition-colors ${sshEnabled ? "bg-accent border-accent" : "border-border"}`} />
            SSH Tunnel
          </button>

          {sshEnabled && (
            <div className="mt-3 pl-5 space-y-3 border-l border-border">
              <div className="flex gap-3">
                <div className="flex-1">
                  <label className="block text-text-secondary text-xs mb-1">SSH Host</label>
                  <input
                    type="text"
                    value={sshHost}
                    onChange={(e) => setSshHost(e.target.value)}
                    placeholder="ssh.example.com"
                    className="w-full px-3 py-1.5 bg-bg-primary border border-border rounded text-text-primary text-sm focus:border-accent focus:outline-none"
                  />
                </div>
                <div className="w-24">
                  <label className="block text-text-secondary text-xs mb-1">SSH Port</label>
                  <input
                    type="number"
                    value={sshPort}
                    onChange={(e) => setSshPort(Number(e.target.value) || 22)}
                    className="w-full px-3 py-1.5 bg-bg-primary border border-border rounded text-text-primary text-sm focus:border-accent focus:outline-none"
                  />
                </div>
              </div>

              <div>
                <label className="block text-text-secondary text-xs mb-1">SSH Username</label>
                <input
                  type="text"
                  value={sshUsername}
                  onChange={(e) => setSshUsername(e.target.value)}
                  placeholder="root"
                  className="w-full px-3 py-1.5 bg-bg-primary border border-border rounded text-text-primary text-sm focus:border-accent focus:outline-none"
                />
              </div>

              <div>
                <label className="block text-text-secondary text-xs mb-1">Authentication</label>
                <div className="flex gap-3 mb-2">
                  <button
                    type="button"
                    onClick={() => setSshAuthType("Password")}
                    className={`px-3 py-1 rounded text-xs border transition-colors cursor-pointer ${
                      sshAuthType === "Password"
                        ? "border-accent bg-accent/20 text-accent"
                        : "border-border text-text-secondary hover:border-text-muted"
                    }`}
                  >
                    Password
                  </button>
                  <button
                    type="button"
                    onClick={() => setSshAuthType("KeyFile")}
                    className={`px-3 py-1 rounded text-xs border transition-colors cursor-pointer ${
                      sshAuthType === "KeyFile"
                        ? "border-accent bg-accent/20 text-accent"
                        : "border-border text-text-secondary hover:border-text-muted"
                    }`}
                  >
                    SSH Key
                  </button>
                </div>

                {sshAuthType === "Password" ? (
                  <input
                    type="password"
                    value={sshPassword}
                    onChange={(e) => setSshPassword(e.target.value)}
                    placeholder="SSH password"
                    className="w-full px-3 py-1.5 bg-bg-primary border border-border rounded text-text-primary text-sm focus:border-accent focus:outline-none"
                  />
                ) : (
                  <div className="space-y-2">
                    <div className="flex gap-2">
                      <input
                        type="text"
                        value={sshKeyPath}
                        onChange={(e) => setSshKeyPath(e.target.value)}
                        placeholder="Path to private key (e.g. ~/.ssh/id_ed25519)"
                        className="flex-1 px-3 py-1.5 bg-bg-primary border border-border rounded text-text-primary text-sm font-mono focus:border-accent focus:outline-none"
                      />
                      <button
                        type="button"
                        onClick={async () => {
                          const path = await open({ filters: [{ name: "SSH Key", extensions: ["*"] }] });
                          if (path) setSshKeyPath(typeof path === "string" ? path : (path as { path: string }).path);
                        }}
                        className="px-3 py-1.5 text-xs border border-border rounded text-text-secondary hover:border-accent hover:text-text-primary transition-colors cursor-pointer"
                      >
                        Browse
                      </button>
                    </div>
                    <input
                      type="password"
                      value={sshPassphrase}
                      onChange={(e) => setSshPassphrase(e.target.value)}
                      placeholder="Key passphrase (optional)"
                      className="w-full px-3 py-1.5 bg-bg-primary border border-border rounded text-text-primary text-sm focus:border-accent focus:outline-none"
                    />
                  </div>
                )}
              </div>
            </div>
          )}
        </div>

        {/* Test result */}
        {testResult && (
          <div
            className={`mb-4 px-3 py-2 rounded text-sm ${
              testResult.ok
                ? "bg-success/10 text-success border border-success/30"
                : "bg-error/10 text-error border border-error/30"
            }`}
          >
            {testResult.message}
          </div>
        )}

        {/* Error */}
        {error && (
          <div className="mb-4 px-3 py-2 rounded text-sm bg-error/10 text-error border border-error/30">
            {error}
          </div>
        )}

        {/* Buttons */}
        <div className="flex justify-end gap-3">
          <button
            onClick={onClose}
            className="px-4 py-2 text-sm text-text-secondary hover:text-text-primary transition-colors cursor-pointer"
          >
            Cancel
          </button>
          <button
            onClick={handleTest}
            disabled={testing || !connectionString}
            className="px-4 py-2 text-sm border border-border rounded text-text-primary hover:border-accent disabled:opacity-50 transition-colors cursor-pointer"
          >
            {testing ? "Testing..." : "Test"}
          </button>
          <button
            onClick={handleSave}
            disabled={!connectionString}
            className="px-4 py-2 text-sm border border-accent rounded text-accent hover:bg-accent/10 disabled:opacity-50 transition-colors cursor-pointer"
          >
            Save
          </button>
          <button
            onClick={handleSaveAndConnect}
            disabled={connecting || !connectionString}
            className="px-4 py-2 text-sm bg-accent text-bg-primary rounded hover:bg-accent-hover disabled:opacity-50 transition-colors cursor-pointer"
          >
            {connecting ? "Connecting..." : "Save & Connect"}
          </button>
        </div>
      </div>
    </div>
  );
}

function extractHost(connStr: string): string {
  // PG key-value: host=localhost
  const hostMatch = connStr.match(/host=(\S+)/i);
  if (hostMatch) return hostMatch[1];
  // SQL Server ADO.NET: Server=tcp:hostname,port or Server=hostname
  const serverMatch = connStr.match(/Server\s*=\s*(?:tcp:)?([^,;\s]+)/i);
  if (serverMatch) return serverMatch[1];
  // URL format (PG URI, MySQL URL)
  try {
    const url = new URL(connStr);
    return url.hostname || "localhost";
  } catch {
    return "localhost";
  }
}
