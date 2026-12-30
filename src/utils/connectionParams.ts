import type { DatabaseEngine } from "../types/database";

/**
 * Parametry polaczenia wpisywane polami formularza. Backend zna tylko connection string,
 * wiec parametry sa skladane do formatu, ktory parsuje dany silnik:
 *  - PG:    libpq key=value (`parse_pg_config`, cudzyslowy '...' z escape \)
 *  - MSSQL: ADO.NET (`Config::from_ado_string`, wartosci w '...' z podwojeniem ')
 *  - MySQL: URL mysql:// (percent-encoding; key-value MySQL nie wspiera cudzyslowow)
 * Nieznane opcje z wczytanego stringa trafiaja do `extra` i wracaja przy skladaniu (bez strat).
 */
export interface ConnParams {
  host: string;
  port: string;
  database: string;
  user: string;
  password: string;
  /** PG: sslmode, MSSQL: Encrypt, MySQL: SslMode. "" = domyslne silnika */
  ssl: string;
  /** Tylko MSSQL: TrustServerCertificate */
  trustCert: boolean;
  /** Tylko MSSQL: Integrated Security (konto Windows, bez user/password) */
  integrated: boolean;
  /** Tylko MSSQL: Command Timeout w sekundach, "" = bez limitu */
  commandTimeout: string;
  extra: [string, string][];
}

export const DEFAULT_PARAMS: Record<DatabaseEngine, ConnParams> = {
  postgres: { host: "localhost", port: "5432", database: "postgres", user: "postgres", password: "", ssl: "", trustCert: false, integrated: false, commandTimeout: "", extra: [] },
  mssql: { host: "localhost", port: "1433", database: "master", user: "sa", password: "", ssl: "", trustCert: true, integrated: false, commandTimeout: "", extra: [] },
  mysql: { host: "localhost", port: "3306", database: "mysql", user: "root", password: "", ssl: "", trustCert: false, integrated: false, commandTimeout: "", extra: [] },
};

export const SSL_LABEL: Record<DatabaseEngine, string> = {
  postgres: "SSL mode",
  mssql: "Encrypt",
  mysql: "SSL mode",
};

export const SSL_OPTIONS: Record<DatabaseEngine, { value: string; label: string }[]> = {
  postgres: [
    { value: "", label: "prefer (default)" },
    { value: "disable", label: "disable" },
    { value: "require", label: "require (no cert check)" },
    { value: "verify-ca", label: "verify-ca" },
    { value: "verify-full", label: "verify-full" },
  ],
  mssql: [
    { value: "", label: "default" },
    { value: "true", label: "true" },
    { value: "false", label: "false" },
  ],
  mysql: [
    { value: "", label: "none (default)" },
    { value: "required", label: "required (no cert check)" },
    { value: "verify-ca", label: "verify-ca" },
    { value: "verify-full", label: "verify-full" },
  ],
};

// ---------------------------------------------------------------------------
// Build
// ---------------------------------------------------------------------------

function pgQuote(v: string): string {
  if (v !== "" && !/[\s'\\;]/.test(v)) return v;
  return `'${v.replace(/\\/g, "\\\\").replace(/'/g, "\\'")}'`;
}

function adoQuote(v: string): string {
  if (v === "" || !/[;'"={}\s]/.test(v)) return v;
  return `'${v.replace(/'/g, "''")}'`;
}

export function buildConnectionString(engine: DatabaseEngine, p: ConnParams): string {
  const host = p.host.trim();
  const port = p.port.trim();
  const database = p.database.trim();
  const user = p.user.trim();

  if (engine === "postgres") {
    // Backend traktuje kazdy string PG z ';' jak format .NET (normalize_connection_string),
    // wiec wartosci ze srednikiem ida przez URL (percent-encoding)
    const values = [host, port, database, user, p.password, ...p.extra.map(([, v]) => v)];
    if (values.some((v) => v.includes(";"))) {
      const auth = user || p.password
        ? `${encodeURIComponent(user)}${p.password ? `:${encodeURIComponent(p.password)}` : ""}@`
        : "";
      let url = `postgresql://${auth}${host || "localhost"}${port ? `:${port}` : ""}/${encodeURIComponent(database)}`;
      const query: [string, string][] = [...(p.ssl ? [["sslmode", p.ssl] as [string, string]] : []), ...p.extra];
      if (query.length > 0) {
        url += "?" + query.map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join("&");
      }
      return url;
    }
    const parts: string[] = [];
    if (host) parts.push(`host=${pgQuote(host)}`);
    if (port) parts.push(`port=${pgQuote(port)}`);
    if (database) parts.push(`dbname=${pgQuote(database)}`);
    if (user) parts.push(`user=${pgQuote(user)}`);
    if (p.password) parts.push(`password=${pgQuote(p.password)}`);
    if (p.ssl) parts.push(`sslmode=${p.ssl}`);
    for (const [k, v] of p.extra) parts.push(`${k}=${pgQuote(v)}`);
    return parts.join(" ");
  }

  if (engine === "mssql") {
    const parts: string[] = [];
    if (host) parts.push(`Server=tcp:${adoQuote(port ? `${host},${port}` : host)}`);
    if (database) parts.push(`Database=${adoQuote(database)}`);
    if (p.integrated) {
      parts.push("Integrated Security=true");
    } else {
      if (user) parts.push(`User Id=${adoQuote(user)}`);
      if (p.password) parts.push(`Password=${adoQuote(p.password)}`);
    }
    if (p.ssl) parts.push(`Encrypt=${p.ssl}`);
    if (p.trustCert) parts.push("TrustServerCertificate=true");
    if (Number(p.commandTimeout) > 0) parts.push(`Command Timeout=${p.commandTimeout}`);
    for (const [k, v] of p.extra) parts.push(`${k}=${adoQuote(v)}`);
    return parts.join(";") + ";";
  }

  // MySQL URL
  const auth = user || p.password
    ? `${encodeURIComponent(user)}${p.password ? `:${encodeURIComponent(p.password)}` : ""}@`
    : "";
  let url = `mysql://${auth}${host || "localhost"}${port ? `:${port}` : ""}`;
  if (database) url += `/${encodeURIComponent(database)}`;
  const query: [string, string][] = [];
  if (p.ssl === "required") query.push(["require_ssl", "true"], ["verify_ca", "false"], ["verify_identity", "false"]);
  else if (p.ssl === "verify-ca") query.push(["require_ssl", "true"], ["verify_identity", "false"]);
  else if (p.ssl === "verify-full") query.push(["require_ssl", "true"]);
  query.push(...p.extra);
  if (query.length > 0) {
    url += "?" + query.map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join("&");
  }
  return url;
}

// ---------------------------------------------------------------------------
// Parse (null = format nierozpoznany, zostaje tryb connection string)
// ---------------------------------------------------------------------------

/** Port `parse_pg_kv` z postgres.rs */
function parsePgKv(s: string): [string, string][] | null {
  const pairs: [string, string][] = [];
  let i = 0;
  const n = s.length;
  const ws = () => {
    while (i < n && /\s/.test(s[i])) i++;
  };
  for (;;) {
    ws();
    if (i >= n) break;
    const ks = i;
    while (i < n && s[i] !== "=" && !/\s/.test(s[i])) i++;
    const key = s.slice(ks, i).toLowerCase();
    ws();
    if (i >= n || s[i] !== "=") return null;
    i++;
    ws();
    let value = "";
    if (s[i] === "'") {
      i++;
      while (i < n && s[i] !== "'") {
        if (s[i] === "\\" && i + 1 < n) i++;
        value += s[i];
        i++;
      }
      if (i >= n) return null; // niedomkniety cudzyslow
      i++;
    } else {
      while (i < n && !/\s/.test(s[i])) {
        if (s[i] === "\\" && i + 1 < n) i++;
        value += s[i];
        i++;
      }
    }
    pairs.push([key, value]);
  }
  return pairs;
}

/** ADO.NET: pary rozdzielone `;`, wartosci w '...' lub "..." z podwojonym cudzyslowem */
function parseAdo(s: string): [string, string][] | null {
  const pairs: [string, string][] = [];
  let i = 0;
  const n = s.length;
  while (i < n) {
    while (i < n && (s[i] === ";" || /\s/.test(s[i]))) i++;
    if (i >= n) break;
    const ks = i;
    while (i < n && s[i] !== "=" && s[i] !== ";") i++;
    if (s[i] !== "=") return null;
    const key = s.slice(ks, i).trim();
    i++;
    while (i < n && s[i] === " ") i++;
    let value = "";
    const q = s[i];
    if (q === "'" || q === '"') {
      i++;
      for (;;) {
        if (i >= n) return null;
        if (s[i] === q) {
          if (s[i + 1] === q) {
            value += q;
            i += 2;
            continue;
          }
          i++;
          break;
        }
        value += s[i++];
      }
      while (i < n && s[i] !== ";") i++;
    } else {
      const vs = i;
      while (i < n && s[i] !== ";") i++;
      value = s.slice(vs, i).trim();
    }
    pairs.push([key, value]);
  }
  return pairs;
}

function emptyParams(): ConnParams {
  return { host: "", port: "", database: "", user: "", password: "", ssl: "", trustCert: false, integrated: false, commandTimeout: "", extra: [] };
}

function parsePostgres(s: string): ConnParams | null {
  const p = emptyParams();
  if (/^postgres(ql)?:\/\//i.test(s)) {
    let url: URL;
    try {
      url = new URL(s);
    } catch {
      return null;
    }
    if (url.hostname.includes(",")) return null; // multi-host
    p.host = decodeURIComponent(url.hostname);
    p.port = url.port;
    p.user = decodeURIComponent(url.username);
    p.password = decodeURIComponent(url.password);
    p.database = decodeURIComponent(url.pathname.replace(/^\//, ""));
    for (const [k, v] of url.searchParams) {
      if (k.toLowerCase() === "sslmode") p.ssl = v.toLowerCase() === "prefer" ? "" : v.toLowerCase();
      else p.extra.push([k, v]);
    }
    return p;
  }

  // .NET (Npgsql) - tylko gdy wszystkie klucze sa znane, inaczej bysmy je zgubili.
  // Wykrycie: `;klucz=` poza wartosciami w '...' (haslo libpq moze zawierac ';')
  const unquoted = s.replace(/'(?:\\.|[^'\\])*'/g, "''");
  if (/;\s*[A-Za-z][\w ]*=/.test(unquoted) || /^[^=]*=[^;\s]*;\s*$/.test(unquoted)) {
    const pairs = parseAdo(s);
    if (!pairs) return null;
    for (const [k, v] of pairs) {
      switch (k.toLowerCase().replace(/\s+/g, "")) {
        case "host": case "server": p.host = v; break;
        case "port": p.port = v; break;
        case "database": p.database = v; break;
        case "username": case "userid": case "user": p.user = v; break;
        case "password": case "pwd": p.password = v; break;
        case "sslmode": {
          const m = v.toLowerCase().replace(/[-_]/g, "");
          p.ssl = m === "verifyfull" ? "verify-full" : m === "verifyca" ? "verify-ca" : m === "prefer" ? "" : m;
          break;
        }
        default: return null;
      }
    }
    return p;
  }

  const pairs = parsePgKv(s);
  if (!pairs) return null;
  for (const [k, v] of pairs) {
    switch (k) {
      case "host": p.host = v; break;
      case "port": p.port = v; break;
      case "dbname": p.database = v; break;
      case "user": p.user = v; break;
      case "password": p.password = v; break;
      case "sslmode": p.ssl = v.toLowerCase() === "prefer" ? "" : v.toLowerCase(); break;
      default: p.extra.push([k, v]);
    }
  }
  return p;
}

function parseMssql(s: string): ConnParams | null {
  const pairs = parseAdo(s);
  if (!pairs) return null;
  const p = emptyParams();
  for (const [k, v] of pairs) {
    // Jak uses_integrated_security w mssql.rs: bez spacji i `_` (Trusted_Connection)
    switch (k.toLowerCase().replace(/[\s_]+/g, "")) {
      case "server": case "datasource": case "address": case "addr": case "networkaddress": {
        const hostPort = v.replace(/^tcp:/i, "");
        const comma = hostPort.lastIndexOf(",");
        if (comma >= 0) {
          p.host = hostPort.slice(0, comma).trim();
          p.port = hostPort.slice(comma + 1).trim();
        } else {
          p.host = hostPort.trim();
        }
        break;
      }
      case "database": case "initialcatalog": p.database = v; break;
      case "userid": case "uid": case "user": case "username": p.user = v; break;
      case "password": case "pwd": p.password = v; break;
      case "encrypt": p.ssl = v.toLowerCase(); break;
      case "trustservercertificate": p.trustCert = /^(true|yes)$/i.test(v); break;
      case "integratedsecurity": case "trustedconnection": p.integrated = /^(true|yes|sspi)$/i.test(v); break;
      case "commandtimeout":
        if (/^\d+$/.test(v)) p.commandTimeout = Number(v) > 0 ? v : "";
        else p.extra.push([k, v]);
        break;
      default: p.extra.push([k, v]);
    }
  }
  // Integrated + jawne konto (logowanie jako inny uzytkownik Windows) - formularz tego nie ma
  if (p.integrated && (p.user || p.password)) return null;
  return p;
}

function parseMysql(s: string): ConnParams | null {
  const p = emptyParams();
  if (/^mysql:\/\//i.test(s)) {
    let url: URL;
    try {
      url = new URL(s);
    } catch {
      return null;
    }
    p.host = decodeURIComponent(url.hostname);
    p.port = url.port;
    p.user = decodeURIComponent(url.username);
    p.password = decodeURIComponent(url.password);
    p.database = decodeURIComponent(url.pathname.replace(/^\//, ""));
    let requireSsl = false;
    let verifyCa = true;
    let verifyIdentity = true;
    for (const [k, v] of url.searchParams) {
      if (k === "require_ssl") requireSsl = v === "true";
      else if (k === "verify_ca") verifyCa = v !== "false";
      else if (k === "verify_identity") verifyIdentity = v !== "false";
      else p.extra.push([k, v]);
    }
    if (requireSsl) p.ssl = !verifyCa ? "required" : !verifyIdentity ? "verify-ca" : "verify-full";
    return p;
  }

  // Key-value (.NET) - skladamy z powrotem do URL, wiec nieznane klucze = brak wsparcia
  const pairs = parseAdo(s);
  if (!pairs) return null;
  for (const [k, v] of pairs) {
    switch (k.toLowerCase().replace(/\s+/g, "")) {
      case "host": case "server": case "datasource": p.host = v; break;
      case "port": p.port = v; break;
      case "database": case "initialcatalog": p.database = v; break;
      case "username": case "userid": case "uid": case "user": p.user = v; break;
      case "password": case "pwd": p.password = v; break;
      case "sslmode": case "ssl-mode": {
        const m = v.toLowerCase().replace(/[-_]/g, "");
        p.ssl = m === "required" ? "required" : m === "verifyca" ? "verify-ca"
          : m === "verifyfull" || m === "verifyidentity" ? "verify-full" : "";
        break;
      }
      default: return null;
    }
  }
  return p;
}

export function parseConnectionString(engine: DatabaseEngine, s: string): ConnParams | null {
  const trimmed = s.trim();
  if (!trimmed) return { ...DEFAULT_PARAMS[engine], extra: [] };
  if (engine === "postgres") return parsePostgres(trimmed);
  if (engine === "mssql") return parseMssql(trimmed);
  return parseMysql(trimmed);
}
