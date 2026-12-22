import type { EditorTab, EndTransactionResult, TxStatus } from "../types/database";

/** Otwarta albo przerwana transakcja karty (stan nie-idle). */
export type OpenTxStatus = Exclude<TxStatus, "idle">;

/** Otwarta albo przerwana transakcja karty — tylko na polaczeniu, na ktorym ja odczytano
 *  (po rozlaczeniu sesji, a z nia transakcji, juz nie ma). */
export function openTx(tab: EditorTab, activeConnections: ReadonlyMap<string, string>): OpenTxStatus | null {
  const tx = tab.tx;
  if (!tx || tx.status === "idle") return null;
  return activeConnections.get(tab.workspaceId) === tx.connectionId ? tx.status : null;
}

/** Karty z otwarta transakcja (opcjonalnie tylko z podanych polaczen workspace). */
export function tabsWithOpenTx(
  tabs: readonly EditorTab[],
  activeConnections: ReadonlyMap<string, string>,
  workspaceIds?: ReadonlySet<string>
): EditorTab[] {
  return tabs.filter((t) => (!workspaceIds || workspaceIds.has(t.workspaceId)) && openTx(t, activeConnections));
}

/** Tresc pytania przed zamknieciem sesji kart z otwarta transakcja; `action` np. "Disconnecting". */
export function txDropPrompt(tabs: readonly EditorTab[], action: string): string {
  const head = tabs.length === 1 ? "This tab has an open transaction" : `${tabs.length} tabs have open transactions`;
  const list = tabs.map((t) => `• ${t.title}`).join("\n");
  return `${head}:\n${list}\n\n${action} rolls ${tabs.length === 1 ? "it" : "them"} back.`;
}

export const TX_DIALOG_TITLE = "Open transaction";
export const COMMIT_LABEL = "Commit";
export const ROLLBACK_LABEL = "Roll back";

export type CloseTabChoice = "commit" | "rollback" | "cancel";

/** Odpowiedz `message()` z przyciskami Yes/No/Cancel: zaleznie od platformy klucz przycisku albo etykieta. */
export function closeTabChoice(answer: string): CloseTabChoice {
  if (answer === "Yes" || answer === COMMIT_LABEL) return "commit";
  if (answer === "No" || answer === ROLLBACK_LABEL) return "rollback";
  return "cancel";
}

export interface TxFeedback {
  kind: "success" | "warning" | "error" | "info";
  text: string;
}

/** Komunikat dla uzytkownika po COMMIT/ROLLBACK. */
export function endTxFeedback(commit: boolean, res: EndTransactionResult, errorText?: string): TxFeedback {
  switch (res.outcome) {
    case "done":
      return { kind: "success", text: commit ? "Transaction committed" : "Transaction rolled back" };
    case "no_transaction":
      // Sesja zamknieta (Stop/KILL, zerwane polaczenie) — serwer wycofal zmiany juz wczesniej
      return commit
        ? {
            kind: "warning",
            text: "Nothing was committed: the tab has no open transaction any more — the server already rolled it back (query stopped or connection lost)",
          }
        : { kind: "info", text: "No open transaction — nothing to roll back" };
    case "refused":
      return { kind: "error", text: `Commit refused: ${errorText ?? "the transaction was aborted by an error"}` };
    case "failed": {
      const verb = commit ? "Commit" : "Rollback";
      const after =
        res.status === "idle"
          ? " — the transaction was rolled back"
          : res.status === "failed"
            ? " — the transaction is aborted, roll it back"
            : "";
      return { kind: "error", text: `${verb} failed${after}${errorText ? `: ${errorText}` : ""}` };
    }
  }
}
