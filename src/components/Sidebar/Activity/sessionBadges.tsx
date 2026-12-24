// Wspolne elementy wierszy i szczegolow sesji w monitorze aktywnosci.

import type { ServerSession, SessionState } from "../../../types/database";

export const STATE_DOT: Record<SessionState, string> = {
  active: "bg-success",
  idle: "bg-text-muted/50",
  idle_in_transaction: "bg-warning",
  aborted_transaction: "bg-error",
  background: "border border-text-muted/70",
  other: "bg-text-muted/30",
};

const ORIGIN_BADGE: Record<Exclude<ServerSession["origin"], "other">, { label: string; title: string; cls: string }> = {
  tab: { label: "tab", title: "A session of one of your editor tabs", cls: "bg-accent/20 text-accent" },
  app: {
    label: "app",
    title: "One of this app's own connections (tree and autocomplete metadata)",
    cls: "bg-text-muted/20 text-text-secondary",
  },
  monitor: { label: "monitor", title: "The monitor's own connection", cls: "bg-text-muted/20 text-text-muted" },
};

export function OriginBadge({ origin }: { origin: ServerSession["origin"] }) {
  if (origin === "other") return null;
  const b = ORIGIN_BADGE[origin];
  return (
    <span className={`px-1 rounded text-[9.5px] font-semibold uppercase tracking-wide ${b.cls}`} title={b.title}>
      {b.label}
    </span>
  );
}
