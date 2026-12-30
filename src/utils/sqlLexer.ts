import type { DatabaseEngine } from "../types/database";

/**
 * Lekki lekser SQL wspolny dla: podzialu na zapytania (Ctrl+Enter = zapytanie pod kursorem),
 * parametrow `:name` i kontekstu autouzupelniania. Nie parsuje gramatyki — rozpoznaje tylko
 * granice tokenow, zeby `;`, `:x` czy slowa kluczowe w stringach/komentarzach nie byly brane pod uwage.
 */
export type TokenType =
  | "ws"
  | "comment"
  | "string"
  | "ident" // identyfikator w cudzyslowie: "x", [x], `x`
  | "word"
  | "number"
  | "param" // :name
  | "op"
  | "delim"; // separator wsadu: GO (MSSQL) albo wlasny DELIMITER (MySQL)

export interface Token {
  type: TokenType;
  start: number;
  end: number;
}

// Klasy znakow na kodach (regex per znak byl ~3x wolniejszy — lekser biegnie na kazdy Ctrl+Enter)
const isLetter = (code: number) =>
  (code >= 97 && code <= 122) || (code >= 65 && code <= 90) || code === 95 /* _ */ || code >= 0xc0;
const isDigitCode = (code: number) => code >= 48 && code <= 57;
const isWordStartCode = (code: number) => isLetter(code) || code === 64 /* @ */ || code === 35 /* # */;
/** Tag dollar-quote PG od `lastIndex` (`$$`, `$fn$`); litery spoza ASCII dozwolone jak w identyfikatorach. */
const DOLLAR_TAG = /\$(?:[A-Za-z_\x80-\uffff][\w\x80-\uffff]*)?\$/y;
const isWordCode = (code: number) => isWordStartCode(code) || isDigitCode(code) || code === 36 /* $ */;
const isSpaceCode = (code: number) => code === 32 || (code >= 9 && code <= 13);
const isWordChar = (c: string) => c !== "" && isWordCode(c.charCodeAt(0));
const isDigit = (c: string) => c !== "" && isDigitCode(c.charCodeAt(0));
const STRING_PREFIXES = new Set(["N", "n", "E", "e", "X", "x", "B", "b"]);

/** Koniec linii (indeks znaku `\n` albo dlugosc tekstu). */
function lineEnd(text: string, pos: number): number {
  const nl = text.indexOf("\n", pos);
  return nl === -1 ? text.length : nl;
}

function lineStart(text: string, pos: number): number {
  return text.lastIndexOf("\n", pos - 1) + 1;
}

export function lexSql(text: string, engine: DatabaseEngine | undefined): Token[] {
  const tokens: Token[] = [];
  const n = text.length;
  const mysql = engine === "mysql";
  const mssql = engine === "mssql";
  const pg = engine === "postgres" || engine === undefined;
  // W PG `@` i `#` to operatory (`@@`, `#>>`), nie czesc nazwy jak @zmienna / #tmp
  const isAtOrHash = (code: number) => code === 64 || code === 35;
  const strictPg = engine === "postgres";
  let delimiter = ";"; // MySQL: zmieniany przez DELIMITER
  let i = 0;

  const push = (type: TokenType, start: number, end: number) => {
    tokens.push({ type, start, end });
    i = end;
  };

  /** String w apostrofach od `quotePos`; `backslash` = \ escapuje nastepny znak. */
  const readQuoted = (quotePos: number, quote: string, backslash: boolean): number => {
    let j = quotePos + 1;
    while (j < n) {
      const c = text[j];
      if (backslash && c === "\\") { j += 2; continue; }
      if (c === quote) {
        if (text[j + 1] === quote) { j += 2; continue; }
        return j + 1;
      }
      j++;
    }
    return n;
  };

  while (i < n) {
    const c = text[i];
    const start = i;

    // Wlasny separator MySQL (DELIMITER //) — sprawdzany przed innymi tokenami
    if (delimiter !== ";" && text.startsWith(delimiter, i)) {
      push("delim", start, i + delimiter.length);
      continue;
    }

    const code = text.charCodeAt(i);
    if (isSpaceCode(code)) {
      let j = i + 1;
      while (j < n && isSpaceCode(text.charCodeAt(j))) j++;
      push("ws", start, j);
      continue;
    }

    // Komentarze
    if (c === "-" && text[i + 1] === "-") { push("comment", start, lineEnd(text, i)); continue; }
    if (mysql && c === "#") { push("comment", start, lineEnd(text, i)); continue; }
    if (c === "/" && text[i + 1] === "*") {
      // PG pozwala zagniezdzac /* */
      let depth = 1;
      let j = i + 2;
      while (j < n && depth > 0) {
        if (pg && text[j] === "/" && text[j + 1] === "*") { depth++; j += 2; continue; }
        if (text[j] === "*" && text[j + 1] === "/") { depth--; j += 2; continue; }
        j++;
      }
      push("comment", start, j);
      continue;
    }

    // Stringi z prefiksem: N'..' E'..' X'..' B'..' (slowa sa czytane w calosci, wiec to poczatek tokenu)
    if (STRING_PREFIXES.has(c) && text[i + 1] === "'") {
      const backslash = mysql || ((c === "E" || c === "e") && pg);
      push("string", start, readQuoted(i + 1, "'", backslash));
      continue;
    }
    if (c === "'") { push("string", start, readQuoted(i, "'", mysql)); continue; }
    if (c === '"') { push(mysql ? "string" : "ident", start, readQuoted(i, '"', mysql)); continue; }
    if (c === "`" && mysql) { push("ident", start, readQuoted(i, "`", false)); continue; }
    if (c === "[" && mssql) {
      const close = text.indexOf("]", i + 1);
      let j = close === -1 ? n : close + 1;
      while (text[j] === "]") { // ]] = escapowany ]
        const next = text.indexOf("]", j + 1);
        j = next === -1 ? n : next + 1;
      }
      push("ident", start, j);
      continue;
    }

    // PG: $tag$ ... $tag$ (dollar quoting); $1 = parametr pozycyjny
    if (c === "$" && pg) {
      DOLLAR_TAG.lastIndex = i;
      const m = DOLLAR_TAG.exec(text);
      if (m) {
        const tag = m[0];
        const close = text.indexOf(tag, i + tag.length);
        push("string", start, close === -1 ? n : close + tag.length);
        continue;
      }
      let j = i + 1;
      while (j < n && isDigit(text[j])) j++;
      push("word", start, j);
      continue;
    }

    if (isDigitCode(code) || (c === "." && isDigit(text[i + 1] ?? ""))) {
      let j = i + 1;
      while (j < n && (isWordCode(text.charCodeAt(j)) || text.charCodeAt(j) === 46 /* . */) && !(strictPg && isAtOrHash(text.charCodeAt(j)))) j++;
      push("number", start, j);
      continue;
    }

    if (isWordStartCode(code) && !(strictPg && isAtOrHash(code))) {
      let j = i + 1;
      while (j < n && isWordCode(text.charCodeAt(j)) && !(strictPg && isAtOrHash(text.charCodeAt(j)))) j++;
      const word = text.slice(start, j);
      const upper = word.toUpperCase();

      // GO jako separator wsadu MSSQL — tylko sam w linii (opcjonalnie z licznikiem)
      if (mssql && upper === "GO") {
        const ls = lineStart(text, start);
        const le = lineEnd(text, start);
        if (/^\s*GO(\s+\d+)?\s*$/i.test(text.slice(ls, le))) {
          push("delim", start, le);
          continue;
        }
      }

      // MySQL: DELIMITER xx na poczatku linii zmienia separator
      if (mysql && upper === "DELIMITER" && text.slice(lineStart(text, start), start).trim() === "") {
        const le = lineEnd(text, start);
        const newDelim = text.slice(j, le).trim();
        if (newDelim) delimiter = newDelim;
        push("delim", start, le); // komenda klienta — konczy zapytanie i nie jest wysylana
        continue;
      }

      push("word", start, j);
      continue;
    }

    // Parametr :name (ale nie :: rzutowanie, nie := przypisanie)
    if (c === ":") {
      if (text[i + 1] === ":") { push("op", start, i + 2); continue; }
      const prev = i > 0 ? text[i - 1] : "";
      const m = /^:([A-Za-z_][\w]*)/.exec(text.slice(i, i + 130));
      if (m && !isWordChar(prev) && prev !== ":") { push("param", start, i + m[0].length); continue; }
      push("op", start, i + 1);
      continue;
    }

    push("op", start, i + 1);
  }

  return tokens;
}

export const isSignificant = (t: Token) => t.type !== "ws" && t.type !== "comment";

// --- Podzial na zapytania ---

export interface SqlStatement {
  /** Poczatek pierwszego tokenu (komentarze nad zapytaniem wliczone). */
  start: number;
  /** Koniec ostatniego tokenu kodu, bez separatora. */
  end: number;
  /** Koniec wraz z separatorem `;` (dla GO/DELIMITER = end). */
  sendEnd: number;
  /** Koniec lacznie z separatorem dowolnego typu. */
  fullEnd: number;
  /** Indeksy tokenow [from, to) w tablicy z lexSql. */
  tokenFrom: number;
  tokenTo: number;
}

const BEGIN_NOT_BLOCK = new Set([
  "TRAN", "TRANSACTION", "WORK", "DISTRIBUTED", "DIALOG", "CONVERSATION", "ISOLATION", "READ",
]);
const END_NOT_BLOCK = new Set(["IF", "LOOP", "WHILE", "REPEAT"]);

export interface SplitOptions {
  /** Pusta linia (poza nawiasami i blokami BEGIN/END) rozdziela zapytania. */
  blankLineSeparates: boolean;
}

/**
 * Dzieli tekst na zapytania. Separatory: `;` (poza BEGIN..END / CASE..END), GO w osobnej linii (MSSQL),
 * DELIMITER (MySQL), opcjonalnie pusta linia. Zwraca tylko fragmenty zawierajace kod.
 *
 * PG: backend dzieli wyslany tekst jeszcze raz (`split_sql_statements` w `db/postgres/statements.rs`),
 * wiec podzial po `;` musi byc identyczny — pilnuje tego `test-fixtures/pg-statement-split.json`.
 */
export function splitStatements(
  text: string,
  engine: DatabaseEngine | undefined,
  options: SplitOptions,
  tokens: Token[] = lexSql(text, engine)
): SqlStatement[] {
  const result: SqlStatement[] = [];
  let first = -1; // indeks pierwszego tokenu biezacego zapytania
  let lastCode = -1; // indeks ostatniego tokenu kodu
  let paren = 0;
  let block = 0;
  // PG: `;` chroni tylko BEGIN ATOMIC ... END (cialo funkcji SQL); inne BEGIN to transakcja
  const pg = engine === "postgres";
  let atomic = false;

  const nextWord = (from: number): string | null => {
    for (let k = from; k < tokens.length; k++) {
      const t = tokens[k];
      if (!isSignificant(t)) continue;
      return t.type === "word" ? text.slice(t.start, t.end).toUpperCase() : text.slice(t.start, t.end);
    }
    return null;
  };

  const close = (endTokenIdx: number, sepEnd: number, sendWithSep: boolean) => {
    if (first !== -1 && lastCode !== -1) {
      const end = tokens[lastCode].end;
      result.push({
        start: tokens[first].start,
        end,
        sendEnd: sendWithSep ? sepEnd : end,
        fullEnd: sepEnd,
        tokenFrom: first,
        tokenTo: endTokenIdx,
      });
    }
    first = -1;
    lastCode = -1;
    paren = 0;
    block = 0;
    atomic = false;
  };

  for (let k = 0; k < tokens.length; k++) {
    const t = tokens[k];

    if (t.type === "ws") {
      if (
        options.blankLineSeparates &&
        lastCode !== -1 &&
        paren === 0 &&
        block === 0 &&
        /\n[ \t\r]*\n/.test(text.slice(t.start, t.end))
      ) {
        close(k, tokens[lastCode].end, false);
      }
      continue;
    }

    if (t.type === "delim") {
      close(k, t.end, false);
      continue;
    }

    if (first === -1) first = k;
    if (t.type === "comment") continue;
    lastCode = k;

    if (t.type === "op") {
      const ch = text[t.start];
      if (ch === "(") paren++;
      else if (ch === ")") paren = Math.max(0, paren - 1);
      else if (ch === ";" && (pg ? !atomic : block === 0)) {
        lastCode = k - 1;
        while (lastCode >= first && !isSignificant(tokens[lastCode])) lastCode--;
        if (lastCode < first) { first = -1; lastCode = -1; paren = 0; block = 0; continue; } // samotny `;`
        close(k + 1, t.end, true);
      }
      continue;
    }

    if (t.type === "word") {
      const w = text.slice(t.start, t.end).toUpperCase();
      if (w === "CASE") block++;
      else if (w === "BEGIN") {
        const nw = nextWord(k + 1);
        if (pg) {
          if (nw === "ATOMIC") {
            block = atomic ? block + 1 : 1;
            atomic = true;
          }
        } else if (nw !== null && nw !== ";" && !BEGIN_NOT_BLOCK.has(nw)) block++;
      } else if (w === "END") {
        const nw = nextWord(k + 1);
        if (pg || !(nw && END_NOT_BLOCK.has(nw))) block = Math.max(0, block - 1);
        if (block === 0) atomic = false;
      }
    }
  }
  close(tokens.length, lastCode !== -1 ? tokens[lastCode].end : text.length, false);
  return result;
}

/** Zapytanie pod kursorem: zawierajace kursor, a gdy kursor jest miedzy zapytaniami — poprzednie. */
export function statementAt(statements: SqlStatement[], offset: number): SqlStatement | null {
  if (statements.length === 0) return null;
  let candidate: SqlStatement | null = null;
  for (const s of statements) {
    if (s.start <= offset) candidate = s;
    else break;
  }
  return candidate ?? statements[0];
}

// --- Parametry :name ---

/** Nazwy parametrow `:name` w kolejnosci pierwszego wystapienia. */
export function findParams(text: string, tokens: Token[]): string[] {
  const seen = new Set<string>();
  const names: string[] = [];
  for (const t of tokens) {
    if (t.type !== "param") continue;
    const name = text.slice(t.start + 1, t.end);
    if (!seen.has(name)) {
      seen.add(name);
      names.push(name);
    }
  }
  return names;
}

/** Podstawia wartosci parametrow (tekst SQL wstawiany 1:1). */
export function substituteParams(text: string, tokens: Token[], values: Record<string, string>): string {
  let out = "";
  let pos = 0;
  for (const t of tokens) {
    if (t.type !== "param") continue;
    const name = text.slice(t.start + 1, t.end);
    if (!(name in values)) continue;
    out += text.slice(pos, t.start) + values[name];
    pos = t.end;
  }
  return out + text.slice(pos);
}

// --- Tabela zrodlowa wyniku (Copy as INSERT) ---

/** `SELECT ... FROM <tabela>` bez JOIN-ow i listy tabel — nazwa tabeli tak, jak ja zapisano; inaczej null. */
export function guessSourceTable(text: string, engine: DatabaseEngine | undefined): string | null {
  const sig = lexSql(text, engine).filter(isSignificant);
  const val = (t: Token | undefined) => (t ? text.slice(t.start, t.end) : "");
  const upper = (t: Token | undefined) => (t?.type === "word" ? val(t).toUpperCase() : "");
  if (!["SELECT", "WITH"].includes(upper(sig[0]))) return null;

  let depth = 0;
  let table: string | null = null;
  for (let i = 0; i < sig.length; i++) {
    const t = sig[i];
    const v = val(t);
    if (v === "(") { depth++; continue; }
    if (v === ")") { depth = Math.max(0, depth - 1); continue; }
    if (depth > 0) continue;
    const u = upper(t);
    if (u === "JOIN" || u === "UNION" || u === "INTERSECT" || u === "EXCEPT") return null;
    if (u !== "FROM" || table !== null) continue;

    const first = sig[i + 1];
    if (!first || (first.type !== "word" && first.type !== "ident")) return null;
    let j = i + 1;
    while (val(sig[j + 1]) === "." && sig[j + 2] && (sig[j + 2].type === "word" || sig[j + 2].type === "ident")) j += 2;
    if (val(sig[j + 1]) === "(") return null; // funkcja tablicowa
    table = text.slice(first.start, sig[j].end);
    // Lista tabel: FROM a, b / FROM a x, b y
    let k = j + 1;
    if (upper(sig[k]) === "AS") k++;
    if (sig[k] && (sig[k].type === "word" || sig[k].type === "ident") && !/^(WHERE|GROUP|ORDER|HAVING|LIMIT|OFFSET|FOR|WINDOW|UNION|OPTION|INTO)$/i.test(val(sig[k]))) k++;
    if (val(sig[k]) === ",") return null;
    i = j;
  }
  return table;
}

/** Tabela zrodlowa dla kazdego result setu uruchomionego SQL (gdy da sie dopasowac zapytania 1:1). */
export function guessSourceTables(sql: string, engine: DatabaseEngine | undefined, resultCount: number): (string | null)[] {
  const statements = splitStatements(sql, engine, { blankLineSeparates: false });
  if (statements.length === resultCount) {
    return statements.map((s) => guessSourceTable(sql.slice(s.start, s.end), engine));
  }
  if (resultCount === 1) return [guessSourceTable(sql, engine)];
  return Array(resultCount).fill(null);
}

/** Pierwsze slowa wsadu, ktory moze tylko czytac. */
const READ_STARTS = new Set(["SELECT", "WITH", "DECLARE", "SET", "IF", "WHILE", "BEGIN", "USE", "PRINT"]);
/** Slowa, po ktorych wsad moze cos zmienic (INTO = SELECT ... INTO). */
const WRITE_WORDS = new Set([
  "INSERT", "UPDATE", "DELETE", "MERGE", "TRUNCATE", "INTO", "EXEC", "EXECUTE", "CREATE", "ALTER", "DROP",
  "GRANT", "REVOKE", "DENY", "BACKUP", "RESTORE", "KILL", "DBCC", "BULK", "RECONFIGURE", "SHUTDOWN",
  "WRITETEXT", "UPDATETEXT", "RECEIVE", "SEND",
]);

/**
 * Czy wykonanie `text` moze zmienic dane albo serwer. Ostroznie: nieznany poczatek (np. sama
 * nazwa procedury) = tak. Stringi, komentarze i nazwy w cudzyslowach sie nie licza.
 */
export function mayModifyData(text: string, engine: DatabaseEngine | undefined): boolean {
  let first = true;
  for (const t of lexSql(text, engine)) {
    if (!isSignificant(t)) continue;
    const token = text.slice(t.start, t.end).toUpperCase();
    if (first) {
      if (token === "(" || token === ";") continue;
      if (!READ_STARTS.has(token)) return true;
      first = false;
    }
    if (t.type === "word" && WRITE_WORDS.has(token)) return true;
  }
  return false;
}
