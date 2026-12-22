import { memo, useEffect, useState } from "react";
import { formatElapsed, useQueryProgress } from "../../utils/queryProgress";

/**
 * Czas trwania i liczba odebranych wierszy zapytania karty, na zywo. Tyka wlasnym
 * interwalem — re-renderuje sie tylko ten element, nie rodzic. Nic nie trwa = nic.
 */
export const QueryProgressLabel = memo(function QueryProgressLabel({
  tabId,
  className,
}: {
  tabId: string | undefined;
  className?: string;
}) {
  const progress = useQueryProgress(tabId);
  const [now, setNow] = useState(Date.now);
  const startedAt = progress?.startedAt;

  useEffect(() => {
    if (startedAt === undefined) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 100);
    return () => clearInterval(timer);
  }, [startedAt]);

  if (!progress) return null;
  return (
    <span className={`tabular-nums ${className ?? ""}`}>
      {formatElapsed(now - progress.startedAt)}
      {progress.rows > 0 && (
        <> · {progress.rows.toLocaleString()} row{progress.rows !== 1 ? "s" : ""} fetched</>
      )}
    </span>
  );
});
