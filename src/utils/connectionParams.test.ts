import { describe, expect, it } from "vitest";
import type { DatabaseEngine } from "../types/database";
import { buildConnectionString, DEFAULT_PARAMS, parseConnectionString, type ConnParams } from "./connectionParams";

const params = (engine: DatabaseEngine, over: Partial<ConnParams>): ConnParams => ({
  ...DEFAULT_PARAMS[engine],
  extra: [],
  ...over,
});

const roundTrip = (engine: DatabaseEngine, p: ConnParams) =>
  parseConnectionString(engine, buildConnectionString(engine, p));

const TRICKY = `p a'ss"w;o=r\\d@:/%{}`;

describe("buildConnectionString", () => {
  it("builds libpq key=value for PostgreSQL", () => {
    expect(buildConnectionString("postgres", DEFAULT_PARAMS.postgres)).toBe(
      "host=localhost port=5432 dbname=postgres user=postgres"
    );
    expect(buildConnectionString("postgres", params("postgres", { password: "a b'\\", ssl: "require" }))).toBe(
      "host=localhost port=5432 dbname=postgres user=postgres password='a b\\'\\\\' sslmode=require"
    );
  });

  it("switches PostgreSQL to a URL when a value contains ';' (backend reads ';' as .NET format)", () => {
    const s = buildConnectionString("postgres", params("postgres", { password: "a;b", ssl: "verify-full" }));
    expect(s).toBe("postgresql://postgres:a%3Bb@localhost:5432/postgres?sslmode=verify-full");
  });

  it("builds ADO.NET for SQL Server", () => {
    expect(buildConnectionString("mssql", DEFAULT_PARAMS.mssql)).toBe(
      "Server=tcp:localhost,1433;Database=master;User Id=sa;TrustServerCertificate=true;"
    );
    expect(buildConnectionString("mssql", params("mssql", { password: "a;b'c", trustCert: false, ssl: "true" }))).toBe(
      "Server=tcp:localhost,1433;Database=master;User Id=sa;Password='a;b''c';Encrypt=true;"
    );
  });

  it("writes the SQL Server command timeout only when it is a limit", () => {
    expect(buildConnectionString("mssql", params("mssql", { commandTimeout: "120" }))).toContain(";Command Timeout=120;");
    expect(buildConnectionString("mssql", params("mssql", { commandTimeout: "0" }))).not.toContain("Command Timeout");
    expect(parseConnectionString("mssql", "Server=h;CommandTimeout=0")?.commandTimeout).toBe("");
    expect(parseConnectionString("mssql", "Server=h;Command Timeout=90")?.commandTimeout).toBe("90");
  });

  it("omits the account for SQL Server Windows authentication", () => {
    expect(buildConnectionString("mssql", params("mssql", { integrated: true, password: "x", trustCert: false }))).toBe(
      "Server=tcp:localhost,1433;Database=master;Integrated Security=true;"
    );
  });

  it("builds a URL for MySQL with SSL flags", () => {
    expect(buildConnectionString("mysql", DEFAULT_PARAMS.mysql)).toBe("mysql://root@localhost:3306/mysql");
    expect(buildConnectionString("mysql", params("mysql", { password: "p@ss", ssl: "required" }))).toBe(
      "mysql://root:p%40ss@localhost:3306/mysql?require_ssl=true&verify_ca=false&verify_identity=false"
    );
    expect(buildConnectionString("mysql", params("mysql", { user: "", database: "" }))).toBe("mysql://localhost:3306");
  });
});

describe("parseConnectionString", () => {
  it("returns engine defaults for an empty string", () => {
    for (const engine of ["postgres", "mssql", "mysql"] as const) {
      expect(parseConnectionString(engine, "  ")).toEqual(DEFAULT_PARAMS[engine]);
    }
  });

  it("parses libpq key=value, keeping unknown options", () => {
    expect(parseConnectionString("postgres", "host=h port=5 dbname=d user=u password='a;b' sslmode=prefer application_name=x")).toEqual(
      params("postgres", { host: "h", port: "5", database: "d", user: "u", password: "a;b", ssl: "", trustCert: false, extra: [["application_name", "x"]] })
    );
  });

  it("rejects malformed libpq strings", () => {
    expect(parseConnectionString("postgres", "host")).toBeNull();
    expect(parseConnectionString("postgres", "host=h password='open")).toBeNull();
  });

  it("parses Npgsql strings with known keys only", () => {
    expect(parseConnectionString("postgres", "Host=h;Port=1;Database=d;Username=u;Password=p;SSL Mode=VerifyFull")).toEqual(
      params("postgres", { host: "h", port: "1", database: "d", user: "u", password: "p", ssl: "verify-full", trustCert: false })
    );
    // Nieznany klucz zginalby przy skladaniu - zostaje tryb tekstowy
    expect(parseConnectionString("postgres", "Host=h;Pooling=false")).toBeNull();
  });

  it("parses PostgreSQL URLs and rejects multi-host", () => {
    expect(parseConnectionString("postgres", "postgres://u:p%40@h:6/my%20db?sslmode=require&connect_timeout=5")).toEqual(
      params("postgres", { host: "h", port: "6", database: "my db", user: "u", password: "p@", ssl: "require", trustCert: false, extra: [["connect_timeout", "5"]] })
    );
    expect(parseConnectionString("postgres", "postgresql://h1,h2/db")).toBeNull();
  });

  it("parses SQL Server ADO.NET synonyms", () => {
    expect(parseConnectionString("mssql", "Data Source=srv\\inst;Initial Catalog=db;Integrated Security=SSPI;Application Name=app")).toEqual(
      params("mssql", { host: "srv\\inst", port: "", database: "db", user: "", trustCert: false, integrated: true, extra: [["Application Name", "app"]] })
    );
    expect(parseConnectionString("mssql", "Server=tcp:h, 1444;UID=u;PWD=\"a\"\"b\";Encrypt=True;TrustServerCertificate=yes")).toEqual(
      params("mssql", { host: "h", port: "1444", database: "", user: "u", password: 'a"b', ssl: "true", trustCert: true })
    );
  });

  it("recognizes Trusted_Connection as Windows authentication", () => {
    expect(parseConnectionString("mssql", "Server=h;Trusted_Connection=yes;")).toEqual(
      params("mssql", { host: "h", port: "", database: "", user: "", trustCert: false, integrated: true })
    );
  });

  it("rejects SQL Server Windows authentication with an explicit account", () => {
    expect(parseConnectionString("mssql", "Server=h;Trusted_Connection=yes;User Id=u")).toBeNull();
    expect(parseConnectionString("mssql", "Server=h;Password='open")).toBeNull();
  });

  it("parses MySQL URLs and key-value strings", () => {
    expect(parseConnectionString("mysql", "mysql://u:p@h:3307/db?verify_identity=false&require_ssl=true&pool_min=1")).toEqual(
      params("mysql", { host: "h", port: "3307", database: "db", user: "u", password: "p", ssl: "verify-ca", extra: [["pool_min", "1"]] })
    );
    expect(parseConnectionString("mysql", "Server=h;Port=3307;Database=d;Uid=u;Pwd=p;SslMode=Required")).toEqual(
      params("mysql", { host: "h", port: "3307", database: "d", user: "u", password: "p", ssl: "required" })
    );
    expect(parseConnectionString("mysql", "Server=h;Pooling=false")).toBeNull();
  });
});

describe("round trip build → parse", () => {
  const cases: [string, DatabaseEngine, Partial<ConnParams>][] = [
    ["postgres key=value", "postgres", { host: "db.local", user: "a user", password: `p a'ss"w=o\\rd`, database: "my db", ssl: "verify-ca", extra: [["application_name", "x y"]] }],
    ["postgres URL (';' in password)", "postgres", { user: "u", password: TRICKY, database: "d b", ssl: "require", extra: [["connect_timeout", "5"]] }],
    ["mssql", "mssql", { host: "srv", user: "do main\\u", password: TRICKY, database: "d;b", ssl: "false", extra: [["Application Name", "a;'b"]] }],
    ["mssql command timeout", "mssql", { commandTimeout: "300" }],
    ["mssql integrated", "mssql", { user: "", password: "", integrated: true, trustCert: false }],
    ["mysql required", "mysql", { user: "u@x", password: TRICKY, database: "d b", ssl: "required", extra: [["pool_min", "1"]] }],
    ["mysql verify-ca", "mysql", { ssl: "verify-ca" }],
    ["mysql verify-full", "mysql", { ssl: "verify-full" }],
  ];

  it.each(cases)("%s", (_name, engine, over) => {
    const p = params(engine, over);
    expect(roundTrip(engine, p)).toEqual(p);
  });
});
