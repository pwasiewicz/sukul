// Kategorie operatorow (kolory, etykiety), formatowanie liczb, grubosc strzalek.



export type OpCategory = "scan" | "index" | "join" | "sort" | "aggregate" | "hash" | "other";

export function categorizeOp(type: string): OpCategory {
  const t = type.toLowerCase();
  if (t.includes("join") || t.includes("nested loop")) return "join";
  if (
    t.includes("index seek") ||
    t.includes("index only scan") ||
    t.includes("bitmap index") ||
    t === "eq_ref" ||
    t === "ref" ||
    t === "const" ||
    t === "system" ||
    t === "range"
  )
    return "index";
  if (t.includes("scan") || t === "all") return "scan";
  if (t.includes("sort") || t.includes("order")) return "sort";
  if (t.includes("aggregate") || t.includes("group")) return "aggregate";
  if (t.includes("hash")) return "hash";
  return "other";
}

interface CatStyle {
  color: string;
  badge: string;
  bar: string;
  label: string;
}

export const CAT: Record<OpCategory, CatStyle> = {
  scan: { color: "var(--color-error)", badge: "bg-error/20 text-error", bar: "bg-error", label: "SCAN" },
  index: { color: "var(--color-success)", badge: "bg-success/20 text-success", bar: "bg-success", label: "IDX" },
  join: { color: "var(--color-accent)", badge: "bg-accent/20 text-accent", bar: "bg-accent", label: "JOIN" },
  sort: { color: "var(--color-warning)", badge: "bg-warning/20 text-warning", bar: "bg-warning", label: "SORT" },
  aggregate: {
    color: "var(--color-accent-hover)",
    badge: "bg-accent-hover/20 text-accent-hover",
    bar: "bg-accent-hover",
    label: "AGG",
  },
  hash: { color: "var(--color-warning)", badge: "bg-warning/15 text-warning", bar: "bg-warning", label: "HASH" },
  other: { color: "var(--color-text-muted)", badge: "bg-bg-elevated text-text-muted", bar: "bg-text-muted", label: "OP" },
};

export function formatNumber(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`;
  if (n > 0 && n < 10 && !Number.isInteger(n)) return n.toFixed(1);
  return String(Math.round(n));
}

export function formatCost(n: number): string {
  if (n === 0) return "0";
  if (n < 0.01) return n.toExponential(1);
  return n.toFixed(2);
}

export function arrowWidth(rows: number, maxRows: number): number {
  if (maxRows <= 0) return 2;
  return 1.5 + (rows / maxRows) * 8.5;
}

export function arrowStroke(rows: number, maxRows: number): string {
  if (maxRows <= 0) return "var(--color-text-muted)";
  const ratio = rows / maxRows;
  if (ratio < 0.33) return "var(--color-success)";
  if (ratio < 0.66) return "var(--color-warning)";
  return "var(--color-error)";
}
