//! Podzial skryptu na instrukcje i ich klasyfikacja (bez polaczenia z baza).

use crate::db::types::line_at_offset;

/// Linia bledu w wyslanym SQL: `position` (znaki od 1, w tekscie instrukcji) albo poczatek instrukcji.
pub(super) fn error_line(position: Option<u32>, stmt_text: &str, stmt_line: u32) -> u32 {
    let Some(pos) = position else { return stmt_line };
    let byte = stmt_text
        .char_indices()
        .nth((pos as usize).saturating_sub(1))
        .map(|(i, _)| i)
        .unwrap_or(stmt_text.len());
    stmt_line + line_at_offset(stmt_text, byte) - 1
}

/// Instrukcja bez kolumn, dla ktorej liczba wierszy ma sens ("(N rows affected)" takze dla 0).
/// DDL/SET/BEGIN tez zwracaja 0 — dla nich bez komunikatu. WITH bez kolumn = CTE z DML.
pub(super) fn reports_row_count(stmt: &str) -> bool {
    matches!(first_keyword(stmt).as_str(), "INSERT" | "UPDATE" | "DELETE" | "MERGE" | "COPY" | "WITH")
}

/// Instrukcje, ktore nigdy nie zwracaja wierszy (bez RETURNING): wykonywane jedna runda
/// (nienazwany Parse + Bind + Execute + Sync) zamiast `prepare` + `execute` — skrypt z tysiacami
/// INSERT-ow to o polowe mniej rund do serwera. Zapytania z wynikiem zostaja przy `prepare`:
/// `query_typed` rozwiazuje nieznane typy kolumn (enum, PostGIS) zapytaniem w trakcie strumienia,
/// a przy duzym wyniku pelny kanal odpowiedzi zatrzymuje czytanie polaczenia (zakleszczenie).
/// Falszywe "nie" (RETURNING w literale/ciele funkcji) = tylko wolniejsza sciezka.
pub(super) fn returns_no_rows(stmt: &str) -> bool {
    matches!(
        first_keyword(stmt).as_str(),
        "INSERT" | "UPDATE" | "DELETE" | "MERGE" | "CREATE" | "ALTER" | "DROP" | "TRUNCATE" | "GRANT"
            | "REVOKE" | "COMMENT" | "SET" | "RESET" | "BEGIN" | "START" | "COMMIT" | "END" | "ROLLBACK"
            | "ABORT" | "SAVEPOINT" | "RELEASE" | "DO" | "LOCK" | "REFRESH" | "VACUUM" | "ANALYZE"
            | "CLUSTER" | "REINDEX" | "DISCARD" | "NOTIFY" | "LISTEN" | "UNLISTEN"
    ) && !stmt
        .split(|c: char| !(c.is_ascii_alphanumeric() || c == '_'))
        .any(|w| w.eq_ignore_ascii_case("RETURNING"))
}

/// Pierwsze slowo instrukcji (wielkimi literami), po komentarzach na poczatku.
fn first_keyword(stmt: &str) -> String {
    let mut rest = stmt;
    loop {
        rest = rest.trim_start();
        if let Some(r) = rest.strip_prefix("--") {
            rest = r.split_once('\n').map(|(_, t)| t).unwrap_or("");
        } else if let Some(r) = rest.strip_prefix("/*") {
            rest = r.split_once("*/").map(|(_, t)| t).unwrap_or("");
        } else {
            break;
        }
    }
    rest.chars()
        .take_while(|c| c.is_ascii_alphabetic())
        .collect::<String>()
        .to_ascii_uppercase()
}

/// Znak identyfikatora PG. Bajty >= 0x80 (UTF-8) serwer tez traktuje jak litery.
fn is_ident_start(b: u8) -> bool {
    b.is_ascii_alphabetic() || b == b'_' || b >= 0x80
}

fn is_ident_byte(b: u8) -> bool {
    is_ident_start(b) || b.is_ascii_digit() || b == b'$'
}

/// Koniec ciagu bajtow spelniajacych `pred`, od `from`.
fn scan_while(bytes: &[u8], from: usize, pred: impl Fn(u8) -> bool) -> usize {
    bytes[from..].iter().position(|&b| !pred(b)).map_or(bytes.len(), |n| from + n)
}

/// Koniec napisu otwartego cudzyslowem na `open` (podwojony cudzyslow = znak w srodku).
fn quoted_end(bytes: &[u8], open: usize, backslash: bool) -> usize {
    let quote = bytes[open];
    let mut i = open + 1;
    while i < bytes.len() {
        if backslash && bytes[i] == b'\\' {
            i += 2;
        } else if bytes[i] != quote {
            i += 1;
        } else if bytes.get(i + 1) == Some(&quote) {
            i += 2;
        } else {
            return i + 1;
        }
    }
    bytes.len()
}

/// Koniec komentarza blokowego (PG pozwala zagniezdzac); niedomkniety siega konca tekstu.
fn block_comment_end(bytes: &[u8], open: usize) -> usize {
    let mut i = open + 2;
    let mut depth = 1;
    while i < bytes.len() && depth > 0 {
        if bytes[i..].starts_with(b"/*") {
            depth += 1;
            i += 2;
        } else if bytes[i..].starts_with(b"*/") {
            depth -= 1;
            i += 2;
        } else {
            i += 1;
        }
    }
    i
}

/// Koniec tokenu od `$`: `$tag$ ... $tag$` (niedomkniety = do konca tekstu) albo `$1`.
fn dollar_end(sql: &str, open: usize) -> usize {
    let bytes = sql.as_bytes();
    let mut i = open + 1;
    if i < bytes.len() && is_ident_start(bytes[i]) {
        i = scan_while(bytes, i, |b| is_ident_byte(b) && b != b'$');
    }
    if bytes.get(i) == Some(&b'$') {
        let tag = &sql[open..=i];
        return sql[i + 1..].find(tag).map_or(sql.len(), |pos| i + 1 + pos + tag.len());
    }
    scan_while(bytes, open + 1, |b| b.is_ascii_digit())
}

/// Dzieli skrypt na instrukcje po `;` poza napisami, identyfikatorami w cudzyslowie, `$$`,
/// komentarzami i cialem `BEGIN ATOMIC ... END` (funkcje SQL od PG 14). Instrukcja zaczyna sie
/// od pierwszego tokenu (takze komentarza nad nia), a konczy na ostatnim tokenie kodu;
/// fragmenty puste i z samych komentarzy sa pomijane.
///
/// Edytor dzieli ten sam tekst w `src/utils/sqlLexer.ts` (`splitStatements`) i oba podzialy musza
/// byc identyczne — pilnuje tego wspolny zestaw `test-fixtures/pg-statement-split.json`.
pub(super) fn split_sql_statements(sql: &str) -> Vec<&str> {
    let bytes = sql.as_bytes();
    let mut statements = Vec::new();
    let mut first: Option<usize> = None; // poczatek biezacej instrukcji
    let mut code_end: Option<usize> = None; // koniec ostatniego tokenu kodu
    let mut atomic_depth = 0usize; // BEGIN ATOMIC i CASE wewnatrz niego
    let mut after_begin = false; // poprzedni token kodu to BEGIN
    let mut i = 0;

    while i < bytes.len() {
        let start = i;
        let b = bytes[i];
        if matches!(b, b' ' | 9..=13) {
            i += 1;
            continue;
        }
        if b == b';' && atomic_depth == 0 {
            if let (Some(from), Some(to)) = (first, code_end) {
                statements.push(&sql[from..to]);
            }
            first = None;
            code_end = None;
            after_begin = false;
            i += 1;
            continue;
        }
        first.get_or_insert(start);
        if bytes[i..].starts_with(b"--") {
            i = scan_while(bytes, i, |b| b != b'\n');
            continue;
        }
        if bytes[i..].starts_with(b"/*") {
            i = block_comment_end(bytes, i);
            continue;
        }

        let mut is_begin = false;
        i = match b {
            b'\'' | b'"' => quoted_end(bytes, i, false),
            b'$' => dollar_end(sql, i),
            b'0'..=b'9' => scan_while(bytes, i, |b| is_ident_byte(b) || b == b'.'),
            _ if is_ident_start(b) => {
                let end = scan_while(bytes, i, is_ident_byte);
                let word = &sql[start..end];
                if word.eq_ignore_ascii_case("E") && bytes.get(end) == Some(&b'\'') {
                    quoted_end(bytes, end, true) // E'..' — backslash escapuje
                } else {
                    if word.eq_ignore_ascii_case("BEGIN") {
                        is_begin = true;
                    } else if word.eq_ignore_ascii_case("ATOMIC") && after_begin
                        || word.eq_ignore_ascii_case("CASE") && atomic_depth > 0
                    {
                        atomic_depth += 1;
                    } else if word.eq_ignore_ascii_case("END") {
                        atomic_depth = atomic_depth.saturating_sub(1);
                    }
                    end
                }
            }
            _ => i + 1,
        };
        after_begin = is_begin;
        code_end = Some(i);
    }

    if let (Some(from), Some(to)) = (first, code_end) {
        statements.push(&sql[from..to]);
    }
    statements
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Te same przypadki sprawdza Vitest (`src/utils/sqlLexer.test.ts`) dla podzialu w edytorze.
    #[test]
    fn split_matches_shared_fixture() {
        #[derive(serde::Deserialize)]
        struct Case {
            name: String,
            sql: String,
            statements: Vec<String>,
        }
        let cases: Vec<Case> =
            serde_json::from_str(include_str!("../../../../test-fixtures/pg-statement-split.json")).unwrap();
        assert!(!cases.is_empty());
        for case in cases {
            assert_eq!(split_sql_statements(&case.sql), case.statements, "{}", case.name);
        }
    }

    #[test]
    fn returns_no_rows_only_for_statements_without_result() {
        for stmt in [
            "INSERT INTO t VALUES (1)",
            "  -- c\n/* x */ update t set a = 1",
            "CREATE TABLE t (a int)",
            "begin",
            "SET search_path = x",
            "DO $$ BEGIN END $$",
        ] {
            assert!(returns_no_rows(stmt), "{stmt}");
        }
        for stmt in [
            "SELECT 1",
            "WITH x AS (SELECT 1) INSERT INTO t SELECT * FROM x",
            "INSERT INTO t VALUES (1) RETURNING id",
            "delete from t returning *",
            "MERGE INTO t USING s ON true WHEN MATCHED THEN DELETE RETURNING t.*",
            "SHOW search_path",
            "EXPLAIN ANALYZE INSERT INTO t VALUES (1)",
            "CALL p()",
            "VALUES (1)",
            "COPY t TO STDOUT",
        ] {
            assert!(!returns_no_rows(stmt), "{stmt}");
        }
        // Slowo czesciowe nie jest RETURNING
        assert!(returns_no_rows("INSERT INTO returning_log VALUES (1)"));
    }

    #[test]
    fn row_count_only_for_dml() {
        assert!(reports_row_count("UPDATE t SET a = 1"));
        assert!(reports_row_count("  -- comment\n/* x */ delete from t"));
        assert!(reports_row_count("WITH d AS (DELETE FROM t RETURNING 1) INSERT INTO u SELECT 1"));
        assert!(!reports_row_count("CREATE TABLE t (a int)"));
        assert!(!reports_row_count("SET search_path = x"));
        assert!(!reports_row_count("-- only a comment"));
    }

    #[test]
    fn error_line_from_position() {
        let stmt = "SELECT 1,\n  źle FROM\n  nope";
        // position liczy znaki (nie bajty) od 1: "nope" zaczyna sie w 3. linii instrukcji
        let pos = stmt.chars().position(|c| c == 'n').unwrap() as u32 + 1;
        assert_eq!(error_line(Some(pos), stmt, 5), 7);
        assert_eq!(error_line(Some(1), stmt, 5), 5);
        assert_eq!(error_line(None, stmt, 5), 5);
        // poza tekstem (np. "unexpected end") — ostatnia linia
        assert_eq!(error_line(Some(10_000), stmt, 5), 7);
    }

    #[test]
    fn statement_line_from_slice_offset() {
        let sql = "SELECT 1;\n\n  SELECT 2;";
        let stmts = split_sql_statements(sql);
        let second = stmts.iter().map(|s| s.trim()).find(|s| s.starts_with("SELECT 2")).unwrap();
        let offset = second.as_ptr() as usize - sql.as_ptr() as usize;
        assert_eq!(line_at_offset(sql, offset), 3);
    }
}
