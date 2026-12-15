import type { DatabaseEngine } from "../types/database";

const COMMON_KEYWORDS = [
  "SELECT", "FROM", "WHERE", "AND", "OR", "NOT", "IN", "BETWEEN", "LIKE", "IS", "NULL",
  "INSERT", "INTO", "VALUES", "UPDATE", "SET", "DELETE", "CREATE", "ALTER", "DROP",
  "TABLE", "INDEX", "VIEW", "DATABASE", "SCHEMA", "COLUMN", "CONSTRAINT",
  "PRIMARY", "KEY", "FOREIGN", "REFERENCES", "UNIQUE", "CHECK", "DEFAULT",
  "JOIN", "INNER", "LEFT", "RIGHT", "FULL", "OUTER", "CROSS", "ON", "USING",
  "GROUP", "BY", "ORDER", "HAVING", "DISTINCT", "AS", "CASE", "WHEN", "THEN", "ELSE", "END",
  "EXISTS", "UNION", "INTERSECT", "EXCEPT", "ALL", "ANY", "ASC", "DESC", "WITH",
  "BEGIN", "COMMIT", "ROLLBACK", "TRANSACTION", "TRUNCATE", "GRANT", "REVOKE",
  "OVER", "PARTITION", "ROWS", "RANGE", "PRECEDING", "FOLLOWING", "UNBOUNDED", "CURRENT", "ROW",
  "TRIGGER", "PROCEDURE", "FUNCTION", "RETURNS", "DECLARE", "CURSOR", "FETCH",
];

const ENGINE_KEYWORDS: Record<DatabaseEngine, string[]> = {
  postgres: [
    "LIMIT", "OFFSET", "RETURNING", "ILIKE", "SIMILAR", "NULLS", "FIRST", "LAST", "RECURSIVE",
    "LATERAL", "MATERIALIZED", "CONFLICT", "DO", "NOTHING", "EXPLAIN", "ANALYZE", "VACUUM",
    "SEQUENCE", "EXTENSION", "LANGUAGE", "PLPGSQL", "SECURITY", "DEFINER", "FILTER", "WINDOW",
    "TABLESAMPLE", "ONLY", "SHOW", "RESET", "LISTEN", "NOTIFY", "COPY",
  ],
  mssql: [
    "TOP", "PERCENT", "TIES", "OFFSET", "FETCH", "NEXT", "ONLY", "OUTPUT", "INSERTED", "DELETED",
    "MERGE", "MATCHED", "TARGET", "SOURCE", "EXEC", "EXECUTE", "GO", "USE", "NOLOCK", "TRAN",
    "TRY", "CATCH", "THROW", "RAISERROR", "PRINT", "IDENTITY", "NOCOUNT", "APPLY", "PIVOT",
    "UNPIVOT", "OPTION", "RECOMPILE", "WAITFOR", "DELAY", "IF", "WHILE", "RETURN", "NVARCHAR",
  ],
  mysql: [
    "LIMIT", "OFFSET", "DUPLICATE", "IGNORE", "REPLACE", "STRAIGHT_JOIN", "SHOW", "TABLES",
    "DESCRIBE", "EXPLAIN", "ANALYZE", "USE", "DELIMITER", "ENGINE", "AUTO_INCREMENT", "UNSIGNED",
    "REGEXP", "RLIKE", "SEPARATOR", "LOCK", "UNLOCK", "IF", "RECURSIVE", "WINDOW",
  ],
};

const COMMON_FUNCTIONS = [
  "COUNT", "SUM", "AVG", "MIN", "MAX", "COALESCE", "NULLIF", "CAST", "UPPER", "LOWER", "TRIM",
  "LTRIM", "RTRIM", "LENGTH", "REPLACE", "SUBSTRING", "ROUND", "ABS", "FLOOR", "CEILING",
  "ROW_NUMBER", "RANK", "DENSE_RANK", "NTILE", "LAG", "LEAD", "FIRST_VALUE", "LAST_VALUE",
  "CURRENT_TIMESTAMP", "CURRENT_DATE",
];

const ENGINE_FUNCTIONS: Record<DatabaseEngine, string[]> = {
  postgres: [
    "NOW", "DATE_TRUNC", "DATE_PART", "EXTRACT", "AGE", "TO_CHAR", "TO_DATE", "TO_TIMESTAMP",
    "STRING_AGG", "ARRAY_AGG", "JSON_AGG", "JSONB_AGG", "JSONB_BUILD_OBJECT", "JSON_BUILD_OBJECT",
    "JSONB_EXTRACT_PATH_TEXT", "JSONB_ARRAY_ELEMENTS", "UNNEST", "GENERATE_SERIES", "ARRAY_LENGTH",
    "REGEXP_REPLACE", "REGEXP_MATCHES", "SPLIT_PART", "CONCAT", "CONCAT_WS", "LEFT", "RIGHT",
    "GREATEST", "LEAST", "GEN_RANDOM_UUID", "PG_SIZE_PRETTY", "PG_TOTAL_RELATION_SIZE", "BOOL_AND",
    "BOOL_OR", "PERCENTILE_CONT", "MODE",
  ],
  mssql: [
    "GETDATE", "GETUTCDATE", "SYSDATETIME", "DATEADD", "DATEDIFF", "DATEPART", "DATENAME",
    "EOMONTH", "FORMAT", "CONVERT", "TRY_CAST", "TRY_CONVERT", "ISNULL", "IIF", "CHOOSE", "LEN",
    "CHARINDEX", "PATINDEX", "STUFF", "STRING_AGG", "STRING_SPLIT", "CONCAT", "CONCAT_WS", "LEFT",
    "RIGHT", "NEWID", "SCOPE_IDENTITY", "OBJECT_ID", "OBJECT_NAME", "JSON_VALUE", "JSON_QUERY",
    "OPENJSON", "ISJSON", "COUNT_BIG", "EXISTS",
  ],
  mysql: [
    "NOW", "CURDATE", "CURTIME", "DATE_ADD", "DATE_SUB", "DATEDIFF", "DATE_FORMAT", "STR_TO_DATE",
    "UNIX_TIMESTAMP", "FROM_UNIXTIME", "IFNULL", "IF", "CONCAT", "CONCAT_WS", "GROUP_CONCAT",
    "LEFT", "RIGHT", "LOCATE", "INSTR", "SUBSTRING_INDEX", "JSON_EXTRACT", "JSON_UNQUOTE",
    "JSON_OBJECT", "JSON_ARRAY", "JSON_ARRAYAGG", "JSON_OBJECTAGG", "UUID", "LAST_INSERT_ID",
    "GREATEST", "LEAST", "FIND_IN_SET",
  ],
};

const merged = new Map<string, string[]>();

/** Lista bez duplikatow, liczona raz na silnik (provider woła to na kazdy klawisz). */
function mergedList(kind: string, common: string[], perEngine: Record<DatabaseEngine, string[]>, engine: DatabaseEngine | undefined): string[] {
  const key = `${kind}:${engine ?? ""}`;
  let list = merged.get(key);
  if (!list) {
    list = [...new Set([...common, ...(engine ? perEngine[engine] : [])])];
    merged.set(key, list);
  }
  return list;
}

export const keywordsFor = (engine: DatabaseEngine | undefined) => mergedList("kw", COMMON_KEYWORDS, ENGINE_KEYWORDS, engine);
export const functionsFor = (engine: DatabaseEngine | undefined) => mergedList("fn", COMMON_FUNCTIONS, ENGINE_FUNCTIONS, engine);

/** Wszystkie slowa kluczowe wszystkich silnikow — do odrozniania aliasow od slow kluczowych. */
export const ALL_KEYWORDS = new Set([
  ...COMMON_KEYWORDS,
  ...Object.values(ENGINE_KEYWORDS).flat(),
  "LIMIT", "WHERE", "GROUP", "ORDER", "HAVING", "WINDOW", "NATURAL",
]);
