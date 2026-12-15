import type { DatabaseEngine } from "../../types/database";

const ENGINE_STYLE: Record<DatabaseEngine, { label: string; bg: string; fg: string; name: string }> = {
  postgres: { label: "PG", bg: "#3b6fb6", fg: "#ffffff", name: "PostgreSQL" },
  mssql: { label: "MS", bg: "#c4423a", fg: "#ffffff", name: "SQL Server" },
  mysql: { label: "MY", bg: "#e0912f", fg: "#1b1b1b", name: "MySQL" },
};

export function engineName(engine: DatabaseEngine | undefined): string {
  return engine ? ENGINE_STYLE[engine].name : "";
}

/** Kolorowa plakietka silnika (jak awatar projektu w IDE). */
export function EngineBadge({
  engine,
  size = 18,
  dimmed = false,
}: {
  engine: DatabaseEngine | undefined;
  size?: number;
  dimmed?: boolean;
}) {
  const s = engine ? ENGINE_STYLE[engine] : { label: "?", bg: "#5a5d63", fg: "#ffffff" };
  return (
    <span
      className="inline-flex items-center justify-center shrink-0 font-bold leading-none select-none"
      style={{
        width: size,
        height: size,
        borderRadius: Math.round(size * 0.28),
        background: s.bg,
        color: s.fg,
        fontSize: Math.round(size * 0.5),
        letterSpacing: "-0.02em",
        opacity: dimmed ? 0.45 : 1,
      }}
    >
      {s.label}
    </span>
  );
}

export function AppLogo({ size = 22 }: { size?: number }) {
  return (
    <span
      className="inline-flex items-center justify-center shrink-0 font-bold leading-none select-none"
      style={{
        width: size,
        height: size,
        borderRadius: Math.round(size * 0.28),
        background: "linear-gradient(135deg, #f2b94b 0%, #e5763b 100%)",
        color: "#1b1b1b",
        fontSize: Math.round(size * 0.48),
      }}
    >
      SK
    </span>
  );
}
