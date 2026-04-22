import type { DbError } from "../types/database";

export function normalizeError(err: unknown, fallback = "Unknown error"): DbError {
  if (typeof err === "object" && err !== null && "message" in err) {
    const message = String((err as { message?: unknown }).message ?? fallback);
    const codeValue = (err as { code?: unknown }).code;
    return {
      message,
      code: codeValue === undefined || codeValue === null ? null : String(codeValue),
    };
  }
  if (typeof err === "string") {
    return { message: err, code: null };
  }
  return { message: fallback, code: null };
}

export function formatError(err: DbError): string {
  return err.code ? `${err.message} (code: ${err.code})` : err.message;
}
