import { useId } from "react";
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

/** Logo aplikacji - ta sama grafika co src-tauri/icons/icon.svg. */
export function AppLogo({ size = 22 }: { size?: number }) {
  // id gradientow unikalne per instancja (logo bywa w kilku miejscach naraz)
  const id = "logo" + useId().replace(/[^a-zA-Z0-9_-]/g, "");
  return (
    <svg
      width={size}
      height={size}
      viewBox="48 48 928 928"
      className="shrink-0 select-none"
      aria-label="Sukul"
      role="img"
    >
      <defs>
        <linearGradient id={`${id}bg`} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor="#26324d" />
          <stop offset="1" stopColor="#121722" />
        </linearGradient>
        <linearGradient id={`${id}body`} x1="0" y1="0" x2="1" y2="0">
          <stop offset="0" stopColor="#2f66d8" />
          <stop offset=".45" stopColor="#4a8bff" />
          <stop offset="1" stopColor="#2556c0" />
        </linearGradient>
        <linearGradient id={`${id}top`} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor="#9cc0ff" />
          <stop offset="1" stopColor="#6ea2ff" />
        </linearGradient>
      </defs>
      <rect x="48" y="48" width="928" height="928" rx="208" fill={`url(#${id}bg)`} />
      <path d="M232 300 V736 A280 96 0 0 0 792 736 V300 Z" fill={`url(#${id}body)`} />
      <path d="M232 445 A280 96 0 0 0 792 445 M232 590 A280 96 0 0 0 792 590" fill="none" stroke="#173f96" strokeWidth="14" strokeOpacity=".55" />
      <ellipse cx="512" cy="300" rx="280" ry="96" fill={`url(#${id}top)`} />
      <path d="M352 492 L460 568 L352 644" fill="none" stroke="#ffffff" strokeWidth="44" strokeLinecap="round" strokeLinejoin="round" />
      <rect x="500" y="620" width="160" height="44" rx="22" fill="#f5c46a" />
    </svg>
  );
}
