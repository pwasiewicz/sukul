// Zdarzenia domenowe dotyczace baz (bez Reacta i Monaco). Zrodlo (drzewo) tylko oglasza,
// co sie stalo; skutki rejestruja odbiorcy: cache podpowiedzi (`schemaMetadata`), indeks
// Ctrl+T (`objectIndex`), karty (`useTabs`), selektor bazy edytora (`SqlEditor`).
// Moduly-cache subskrybuja przy zaladowaniu — modul niezaladowany nie ma czego poprawiac.

export interface DatabaseRenamed {
  /** Runtime id polaczenia (cache, indeks, edytor). */
  connectionId: string;
  /** Trwale id z workspace (karty). */
  workspaceId: string;
  from: string;
  to: string;
}

type Listener = (e: DatabaseRenamed) => void;
const renameListeners = new Set<Listener>();

/** Kolejnosc wywolan = kolejnosc subskrypcji; odbiorca nie powinien na niej polegac. */
export function onDatabaseRenamed(listener: Listener): () => void {
  renameListeners.add(listener);
  return () => {
    renameListeners.delete(listener);
  };
}

/** Blad jednego odbiorcy nie zatrzymuje pozostalych. */
export function emitDatabaseRenamed(e: DatabaseRenamed): void {
  for (const listener of [...renameListeners]) {
    try {
      listener(e);
    } catch (err) {
      console.error("databaseRenamed listener failed:", err);
    }
  }
}
