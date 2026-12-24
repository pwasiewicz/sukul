// Zdarzenia sesji kart (bez Reacta). Monitor aktywnosci oglasza, ze zakonczyl/przerwal sesje
// serwera nalezaca do kart; skutki rejestruja odbiorcy (stan transakcji — `useTabTransactions`).

export interface TabSessionsEnded {
  /** Runtime id polaczenia. */
  connectionId: string;
  /** Id kart (= query_id sesji w backendzie). */
  tabs: string[];
}

type Listener = (e: TabSessionsEnded) => void;
const listeners = new Set<Listener>();

export function onTabSessionsEnded(listener: Listener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Blad jednego odbiorcy nie zatrzymuje pozostalych. */
export function emitTabSessionsEnded(e: TabSessionsEnded): void {
  if (e.tabs.length === 0) return;
  for (const listener of [...listeners]) {
    try {
      listener(e);
    } catch (err) {
      console.error("tabSessionsEnded listener failed:", err);
    }
  }
}
