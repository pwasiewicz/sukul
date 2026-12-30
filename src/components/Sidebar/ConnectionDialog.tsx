import { useState } from "react";
import { open } from "@tauri-apps/plugin-dialog";
import { homeDir, join } from "@tauri-apps/api/path";
import type { DatabaseEngine, SavedConnectionConfig, SshTunnelConfig } from "../../types/database";
import { useToast } from "../ToastHost";
import { testConnection } from "../../api/tauri";
import { useTauriCommand } from "../../hooks/useTauriCommand";
import { formatError, normalizeError } from "../../utils/errors";
import {
  DEFAULT_PARAMS,
  SSL_LABEL,
  SSL_OPTIONS,
  buildConnectionString,
  parseConnectionString,
  type ConnParams,
} from "../../utils/connectionParams";
import { ViewIcon } from "../ui/Icons";
import { CONNECTION_COLORS } from "../../utils/connectionColors";

type InputMode = "params" | "string";

const INPUT_CLASS =
  "w-full px-3 py-1.5 bg-bg-primary border border-border rounded-md text-text-primary text-sm focus:border-accent focus:ring-2 focus:ring-accent/25 focus:outline-none";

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
  const [rawString, setRawString] = useState(
    editingConnection?.connection_string ?? DEFAULT_CONN_STRINGS[defaultEngine]
  );
  // Edycja: pola, jesli string da sie rozebrac bez strat; inaczej zostaje tryb connection string
  const [initialParsed] = useState(() =>
    editingConnection
      ? parseConnectionString(editingConnection.engine, editingConnection.connection_string)
      : { ...DEFAULT_PARAMS[defaultEngine], extra: [] }
  );
  const [mode, setMode] = useState<InputMode>(initialParsed ? "params" : "string");
  const [params, setParams] = useState<ConnParams>(
    initialParsed ?? { ...DEFAULT_PARAMS[defaultEngine], extra: [] }
  );
  const [parseError, setParseError] = useState<string | null>(null);
  const [showPassword, setShowPassword] = useState(false);

  const connectionString = mode === "params" ? buildConnectionString(engine, params) : rawString;

  const setParam = <K extends keyof ConnParams>(key: K, value: ConnParams[K]) =>
    setParams((prev) => ({ ...prev, [key]: value }));

  const switchMode = (next: InputMode) => {
    if (next === mode) return;
    setParseError(null);
    if (next === "string") {
      setRawString(buildConnectionString(engine, params));
      setMode("string");
      return;
    }
    const parsed = parseConnectionString(engine, rawString);
    if (!parsed) {
      setParseError("This connection string can't be split into fields without losing options. Edit it as text.");
      return;
    }
    setParams(parsed);
    setMode("params");
  };
  const [displayName, setDisplayName] = useState(
    editingConnection?.display_name ?? ""
  );
  const [color, setColor] = useState<string | undefined>(editingConnection?.color);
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
    color,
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
    <div className="fixed inset-0 bg-black/50 backdrop-blur-[2px] flex items-center justify-center z-50">
      <div className="bg-bg-secondary border border-border rounded-xl w-[520px] p-6 shadow-2xl">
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
                  const oldParams = DEFAULT_PARAMS[engine];
                  const newParams = DEFAULT_PARAMS[e.value];
                  setEngine(e.value);
                  setParseError(null);
                  if (!editingConnection && (rawString === oldDefault || rawString === "")) {
                    setRawString(DEFAULT_CONN_STRINGS[e.value]);
                  }
                  setParams((prev) => {
                    const untouched =
                      prev.host === oldParams.host &&
                      prev.port === oldParams.port &&
                      prev.database === oldParams.database &&
                      prev.user === oldParams.user &&
                      !prev.password;
                    if (untouched) return { ...newParams, extra: [] };
                    return {
                      ...prev,
                      port: prev.port === oldParams.port ? newParams.port : prev.port,
                      ssl: "",
                      trustCert: newParams.trustCert,
                      integrated: false,
                      commandTimeout: "",
                      extra: [],
                    };
                  });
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

        {/* Display name + color */}
        <div className="mb-4 flex gap-3 items-end">
          <div className="flex-1 min-w-0">
            <label className="block text-text-secondary text-sm mb-1">Display Name (optional)</label>
            <input
              type="text"
              value={displayName}
              onChange={(e) => setDisplayName(e.target.value)}
              placeholder="My Database"
              className="w-full px-3 py-2 bg-bg-primary border border-border rounded-md text-text-primary text-sm focus:border-accent focus:ring-2 focus:ring-accent/25 focus:outline-none"
            />
          </div>
          <div className="shrink-0">
            <label className="block text-text-secondary text-sm mb-1">Color</label>
            <div className="h-[38px] flex items-center gap-1.5" role="radiogroup" aria-label="Connection color">
              <button
                type="button"
                role="radio"
                aria-checked={!color}
                title="No color"
                onClick={() => setColor(undefined)}
                className={`w-5 h-5 rounded-full border border-border bg-bg-primary cursor-pointer relative
                  ${!color ? "ring-2 ring-offset-2 ring-offset-bg-secondary ring-text-muted" : ""}`}
              >
                <span className="absolute inset-0 m-auto w-[1.5px] h-4 bg-text-muted rotate-45" />
              </button>
              {CONNECTION_COLORS.map((c) => (
                <button
                  key={c.id}
                  type="button"
                  role="radio"
                  aria-checked={color === c.id}
                  title={c.label}
                  onClick={() => setColor(c.id)}
                  className={`w-5 h-5 rounded-full cursor-pointer ${color === c.id ? "ring-2 ring-offset-2 ring-offset-bg-secondary" : ""}`}
                  style={{ backgroundColor: c.hex, ["--tw-ring-color" as string]: c.hex }}
                />
              ))}
            </div>
          </div>
        </div>

        {/* Connection: fields or raw string */}
        <div className="mb-4">
          <div className="flex items-center justify-between mb-2">
            <label className="text-text-secondary text-sm">Connection</label>
            <div className="flex p-0.5 rounded-md bg-bg-primary border border-border text-xs">
              {(["params", "string"] as const).map((m) => (
                <button
                  key={m}
                  type="button"
                  onClick={() => switchMode(m)}
                  className={`px-2.5 py-1 rounded cursor-pointer transition-colors ${
                    mode === m
                      ? "bg-bg-elevated text-text-primary font-medium"
                      : "text-text-muted hover:text-text-primary"
                  }`}
                >
                  {m === "params" ? "Parameters" : "Connection string"}
                </button>
              ))}
            </div>
          </div>

          {mode === "params" ? (
            <div className="space-y-3">
              <div className="flex gap-3">
                <div className="flex-1">
                  <label className="block text-text-secondary text-xs mb-1">
                    {engine === "mssql" ? "Server" : "Host"}
                  </label>
                  <input
                    type="text"
                    value={params.host}
                    onChange={(e) => setParam("host", e.target.value)}
                    placeholder="localhost"
                    className={INPUT_CLASS}
                  />
                </div>
                <div className="w-24">
                  <label className="block text-text-secondary text-xs mb-1">Port</label>
                  <input
                    type="text"
                    inputMode="numeric"
                    value={params.port}
                    onChange={(e) => setParam("port", e.target.value.replace(/[^0-9]/g, ""))}
                    placeholder={DEFAULT_PARAMS[engine].port}
                    className={INPUT_CLASS}
                  />
                </div>
              </div>
              <div>
                <label className="block text-text-secondary text-xs mb-1">Database</label>
                <input
                  type="text"
                  value={params.database}
                  onChange={(e) => setParam("database", e.target.value)}
                  placeholder={DEFAULT_PARAMS[engine].database}
                  className={INPUT_CLASS}
                />
              </div>
              {engine === "mssql" && (
                <div>
                  <label className="block text-text-secondary text-xs mb-1">Authentication</label>
                  <select
                    value={params.integrated ? "windows" : "sql"}
                    onChange={(e) => setParam("integrated", e.target.value === "windows")}
                    className={`${INPUT_CLASS} cursor-pointer`}
                  >
                    <option value="sql">SQL Server authentication</option>
                    <option value="windows">Windows authentication (current user)</option>
                  </select>
                </div>
              )}
              {!(engine === "mssql" && params.integrated) && (
              <div className="flex gap-3">
                <div className="flex-1">
                  <label className="block text-text-secondary text-xs mb-1">User</label>
                  <input
                    type="text"
                    value={params.user}
                    onChange={(e) => setParam("user", e.target.value)}
                    placeholder={DEFAULT_PARAMS[engine].user}
                    autoComplete="off"
                    className={INPUT_CLASS}
                  />
                </div>
                <div className="flex-1">
                  <label className="block text-text-secondary text-xs mb-1">Password</label>
                  <div className="relative">
                    <input
                      type={showPassword ? "text" : "password"}
                      value={params.password}
                      onChange={(e) => setParam("password", e.target.value)}
                      autoComplete="off"
                      className={`${INPUT_CLASS} pr-9`}
                    />
                    <button
                      type="button"
                      onClick={() => setShowPassword((v) => !v)}
                      className={`absolute right-1.5 top-1/2 -translate-y-1/2 p-1 rounded cursor-pointer ${
                        showPassword ? "text-accent" : "text-text-muted hover:text-text-primary"
                      }`}
                      title={showPassword ? "Hide password" : "Show password"}
                    >
                      <ViewIcon size={15} />
                    </button>
                  </div>
                </div>
              </div>
              )}
              <div className="flex gap-3 items-end">
                <div className="flex-1">
                  <label className="block text-text-secondary text-xs mb-1">{SSL_LABEL[engine]}</label>
                  <select
                    value={params.ssl}
                    onChange={(e) => setParam("ssl", e.target.value)}
                    className={`${INPUT_CLASS} cursor-pointer`}
                  >
                    {SSL_OPTIONS[engine].map((o) => (
                      <option key={o.value} value={o.value}>{o.label}</option>
                    ))}
                    {!SSL_OPTIONS[engine].some((o) => o.value === params.ssl) && (
                      <option value={params.ssl}>{params.ssl}</option>
                    )}
                  </select>
                </div>
                {engine === "mssql" && (
                  <label className="flex-1 flex items-center gap-2 h-[34px] text-sm text-text-secondary cursor-pointer select-none">
                    <input
                      type="checkbox"
                      checked={params.trustCert}
                      onChange={(e) => setParam("trustCert", e.target.checked)}
                      className="accent-[var(--color-accent)] w-3.5 h-3.5 cursor-pointer"
                    />
                    Trust server certificate
                  </label>
                )}
              </div>
              {engine === "mssql" && (
                <div>
                  <label className="block text-text-secondary text-xs mb-1">Command timeout (seconds)</label>
                  <input
                    type="text"
                    inputMode="numeric"
                    maxLength={6}
                    value={params.commandTimeout}
                    onChange={(e) => setParam("commandTimeout", e.target.value.replace(/[^0-9]/g, ""))}
                    placeholder="No limit"
                    title="Stop a query when the server sends nothing for this long. Empty or 0 = no limit"
                    className={INPUT_CLASS}
                  />
                </div>
              )}
              {params.extra.length > 0 && (
                <p className="text-text-muted text-xs">
                  Other options kept:{" "}
                  <span className="font-mono">{params.extra.map(([k, v]) => `${k}=${v}`).join(", ")}</span>
                  {" "}(edit them as connection string)
                </p>
              )}
              <p className="text-text-muted text-[11px] font-mono truncate" title="Generated connection string">
                {buildConnectionString(engine, { ...params, password: params.password ? "••••" : "" })}
              </p>
            </div>
          ) : (
            <>
              <textarea
                value={rawString}
                onChange={(e) => {
                  setRawString(e.target.value);
                  setParseError(null);
                }}
                rows={3}
                className="w-full px-3 py-2 bg-bg-primary border border-border rounded-md text-text-primary text-sm font-mono focus:border-accent focus:ring-2 focus:ring-accent/25 focus:outline-none resize-none"
                placeholder={DEFAULT_CONN_STRINGS[engine]}
              />
              <p className="text-text-muted text-xs mt-1">
                {CONNECTION_HINTS[engine]}
              </p>
            </>
          )}
          {parseError && <p className="text-warning text-xs mt-1">{parseError}</p>}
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
                    className="w-full px-3 py-1.5 bg-bg-primary border border-border rounded-md text-text-primary text-sm focus:border-accent focus:ring-2 focus:ring-accent/25 focus:outline-none"
                  />
                </div>
                <div className="w-24">
                  <label className="block text-text-secondary text-xs mb-1">SSH Port</label>
                  <input
                    type="number"
                    value={sshPort}
                    onChange={(e) => setSshPort(Number(e.target.value) || 22)}
                    className="w-full px-3 py-1.5 bg-bg-primary border border-border rounded-md text-text-primary text-sm focus:border-accent focus:ring-2 focus:ring-accent/25 focus:outline-none"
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
                  className="w-full px-3 py-1.5 bg-bg-primary border border-border rounded-md text-text-primary text-sm focus:border-accent focus:ring-2 focus:ring-accent/25 focus:outline-none"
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
                    className="w-full px-3 py-1.5 bg-bg-primary border border-border rounded-md text-text-primary text-sm focus:border-accent focus:ring-2 focus:ring-accent/25 focus:outline-none"
                  />
                ) : (
                  <div className="space-y-2">
                    <div className="flex gap-2">
                      <input
                        type="text"
                        value={sshKeyPath}
                        onChange={(e) => setSshKeyPath(e.target.value)}
                        placeholder="Path to private key (e.g. ~/.ssh/id_ed25519)"
                        className="flex-1 px-3 py-1.5 bg-bg-primary border border-border rounded-md text-text-primary text-sm font-mono focus:border-accent focus:ring-2 focus:ring-accent/25 focus:outline-none"
                      />
                      <button
                        type="button"
                        onClick={async () => {
                          // Bez filtra rozszerzen: na GTK `*` zamienia sie w `*.*` i chowa id_ed25519/id_rsa
                          const defaultPath = await homeDir().then((h) => join(h, ".ssh")).catch(() => undefined);
                          const path = await open({ title: "Select SSH private key", defaultPath });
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
                      className="w-full px-3 py-1.5 bg-bg-primary border border-border rounded-md text-text-primary text-sm focus:border-accent focus:ring-2 focus:ring-accent/25 focus:outline-none"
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
            className="px-4 py-2 text-sm bg-accent text-on-accent font-medium rounded-md hover:bg-accent-hover disabled:opacity-50 transition-colors cursor-pointer"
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
