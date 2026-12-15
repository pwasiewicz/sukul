import type { DatabaseEngine } from "../types/database";

/** Snippet edytora: `prefix` + Tab/Enter rozwija `body` (skladnia snippetow Monaco: ${1:placeholder}, $0). */
export interface Snippet {
  id: string;
  prefix: string;
  description: string;
  body: string;
  /** Brak = wszystkie silniki. */
  engine?: DatabaseEngine;
}

const LS_SNIPPETS = "sukul-snippets";

export const DEFAULT_SNIPPETS: Snippet[] = [
  { id: "sel", prefix: "sel", description: "SELECT * FROM … WHERE …", body: "SELECT *\nFROM ${1:table}\nWHERE ${2:1 = 1};$0" },
  { id: "selc", prefix: "selc", description: "SELECT COUNT(*)", body: "SELECT COUNT(*)\nFROM ${1:table}\nWHERE ${2:1 = 1};$0" },
  { id: "selg", prefix: "selg", description: "SELECT … GROUP BY … COUNT(*)", body: "SELECT ${2:column}, COUNT(*) AS cnt\nFROM ${1:table}\nGROUP BY ${2:column}\nORDER BY cnt DESC;$0" },
  { id: "ins", prefix: "ins", description: "INSERT INTO … VALUES", body: "INSERT INTO ${1:table} (${2:columns})\nVALUES (${3:values});$0" },
  { id: "upd", prefix: "upd", description: "UPDATE … SET … WHERE", body: "UPDATE ${1:table}\nSET ${2:column} = ${3:value}\nWHERE ${4:condition};$0" },
  { id: "del", prefix: "del", description: "DELETE FROM … WHERE", body: "DELETE FROM ${1:table}\nWHERE ${2:condition};$0" },
  { id: "cte", prefix: "cte", description: "WITH … AS (…) SELECT", body: "WITH ${1:cte} AS (\n  ${2:SELECT 1}\n)\nSELECT *\nFROM ${1:cte};$0" },
  { id: "tx", prefix: "tx", description: "Transaction (BEGIN … ROLLBACK)", body: "BEGIN;\n\n$0\n\nROLLBACK;" },
  { id: "dup", prefix: "dup", description: "Find duplicates", body: "SELECT ${2:column}, COUNT(*) AS cnt\nFROM ${1:table}\nGROUP BY ${2:column}\nHAVING COUNT(*) > 1;$0" },
  { id: "top-mssql", prefix: "top", description: "SELECT TOP n", body: "SELECT TOP ${2:100} *\nFROM ${1:table};$0", engine: "mssql" },
  { id: "tx-mssql", prefix: "tx", description: "Transaction (BEGIN TRAN … ROLLBACK)", body: "BEGIN TRAN;\n\n$0\n\nROLLBACK TRAN;", engine: "mssql" },
  { id: "lim", prefix: "lim", description: "SELECT … LIMIT n", body: "SELECT *\nFROM ${1:table}\nLIMIT ${2:100};$0", engine: "postgres" },
  { id: "lim-mysql", prefix: "lim", description: "SELECT … LIMIT n", body: "SELECT *\nFROM ${1:table}\nLIMIT ${2:100};$0", engine: "mysql" },
];

/** Odczyt cache'owany — autouzupelnianie pyta o snippety na kazdy klawisz. Tablica jest tylko do odczytu. */
let cached: readonly Snippet[] | null = null;

function readSnippets(): Snippet[] {
  try {
    const raw = localStorage.getItem(LS_SNIPPETS);
    if (!raw) return DEFAULT_SNIPPETS;
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed.filter((s): s is Snippet => !!s && typeof s.id === "string" && typeof s.prefix === "string" && typeof s.body === "string")
      : DEFAULT_SNIPPETS;
  } catch {
    return DEFAULT_SNIPPETS;
  }
}

export function loadSnippets(): readonly Snippet[] {
  cached ??= readSnippets();
  return cached;
}

export function saveSnippets(snippets: Snippet[]): void {
  cached = snippets;
  try {
    localStorage.setItem(LS_SNIPPETS, JSON.stringify(snippets));
  } catch {
    // localStorage niedostepny — zostaja w pamieci do restartu
  }
}

/** Snippety dla silnika: wersja dla silnika wygrywa z ogolna o tym samym prefiksie. */
export function snippetsFor(snippets: readonly Snippet[], engine: DatabaseEngine | undefined): Snippet[] {
  const specific = new Set(snippets.filter((s) => s.engine && s.engine === engine).map((s) => s.prefix));
  return snippets.filter((s) =>
    s.engine ? s.engine === engine : !specific.has(s.prefix)
  );
}
