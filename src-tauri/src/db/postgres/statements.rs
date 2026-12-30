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

/// Split SQL text into individual statements on semicolons,
/// respecting single-quoted strings, double-quoted identifiers,
/// dollar-quoted strings ($$...$$, $tag$...$tag$), line comments (--),
/// and block comments (/* */).
pub(super) fn split_sql_statements(sql: &str) -> Vec<&str> {
    let bytes = sql.as_bytes();
    let len = bytes.len();
    let mut splits = Vec::new();
    let mut start = 0;
    let mut i = 0;

    while i < len {
        match bytes[i] {
            b'\'' => {
                // Single-quoted string: skip to closing '.
                // E'...' (escape string) dodatkowo pozwala na \' wewnatrz.
                let is_escape_string = i > 0
                    && matches!(bytes[i - 1], b'E' | b'e')
                    && (i < 2 || !(bytes[i - 2].is_ascii_alphanumeric() || bytes[i - 2] == b'_'));
                i += 1;
                while i < len {
                    if is_escape_string && bytes[i] == b'\\' {
                        i += 2;
                    } else if bytes[i] == b'\'' {
                        i += 1;
                        if i < len && bytes[i] == b'\'' {
                            i += 1; // escaped ''
                        } else {
                            break;
                        }
                    } else {
                        i += 1;
                    }
                }
            }
            b'"' => {
                // Double-quoted identifier: skip to closing "
                i += 1;
                while i < len {
                    if bytes[i] == b'"' {
                        i += 1;
                        if i < len && bytes[i] == b'"' {
                            i += 1; // escaped ""
                        } else {
                            break;
                        }
                    } else {
                        i += 1;
                    }
                }
            }
            b'$' => {
                // Dollar-quoted string: find the tag ($$ or $tag$)
                let tag_start = i;
                i += 1;
                let in_identifier = tag_start > 0
                    && (bytes[tag_start - 1].is_ascii_alphanumeric() || bytes[tag_start - 1] == b'_');
                if in_identifier || (i < len && bytes[i].is_ascii_digit()) {
                    continue; // `a$b` albo `$1` - nie dollar quote
                }
                while i < len && (bytes[i].is_ascii_alphanumeric() || bytes[i] == b'_') {
                    i += 1;
                }
                if i < len && bytes[i] == b'$' {
                    let tag = &sql[tag_start..=i];
                    i += 1;
                    // Find closing tag
                    match sql[i..].find(tag) {
                        Some(pos) => i += pos + tag.len(),
                        // Unterminated dollar quote: reszta to jeden statement
                        None => i = len,
                    }
                }
                // else: just a $ sign, continue
            }
            b'-' if i + 1 < len && bytes[i + 1] == b'-' => {
                // Line comment: skip to end of line
                i += 2;
                while i < len && bytes[i] != b'\n' {
                    i += 1;
                }
            }
            b'/' if i + 1 < len && bytes[i + 1] == b'*' => {
                // Block comment: skip to */  (supports nesting)
                i += 2;
                let mut depth = 1;
                while i + 1 < len && depth > 0 {
                    if bytes[i] == b'/' && bytes[i + 1] == b'*' {
                        depth += 1;
                        i += 2;
                    } else if bytes[i] == b'*' && bytes[i + 1] == b'/' {
                        depth -= 1;
                        i += 2;
                    } else {
                        i += 1;
                    }
                }
            }
            b';' => {
                splits.push(&sql[start..i]);
                i += 1;
                start = i;
            }
            _ => {
                i += 1;
            }
        }
    }

    // Last segment (after last semicolon or entire string if no semicolons)
    let last = &sql[start..];
    if !last.trim().is_empty() {
        splits.push(last);
    }

    // If no splits found but input is non-empty, return the whole input
    if splits.is_empty() && !sql.trim().is_empty() {
        splits.push(sql);
    }

    splits
}

#[cfg(test)]
mod tests {
    use super::*;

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
